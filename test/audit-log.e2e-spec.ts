import request from 'supertest';
import { basicAuth, startTestApp, TestContext } from './utils/test-app';

/**
 * E2E tests that clients only read the audit log, on every endpoint that writes
 * and also for `admin`, who has all permissions.
 */
describe('Audit log (e2e)', () => {
  let ctx: TestContext;
  const admin = basicAuth('admin', 'admin-pw');
  const id = 'AuditRecord:Child:1:2026-01-01T00:00:00.000Z:1-a';
  const record = { _id: id, user: { name: 'user' } };
  const changed = { ...record, _rev: '1-mock', user: { name: 'other' } };

  beforeEach(async () => {
    ctx = await startTestApp((couch) => {
      couch.putDoc('app-audit', record);
    });
  });

  afterEach(() => ctx.stop());

  const send = (
    method: 'get' | 'put' | 'post' | 'delete',
    path: string,
    body?: object | string,
  ) =>
    request(ctx.app.getHttpServer())
      [method](path)
      .set(...admin)
      .send(body);

  /** requests that change a doc in CouchDB */
  const writes = () =>
    ctx.couch.requests.filter(
      ({ method, url }) =>
        ['PUT', 'DELETE'].includes(method) || url.includes('_bulk_docs'),
    );

  it.each<['put' | 'delete', string, object | string | undefined, number]>([
    ['put', `/app-audit/${id}`, changed, 401],
    ['put', `/app-audit/${id}`, { _rev: '1-mock', _deleted: true }, 401],
    ['delete', `/app-audit/${id}?rev=1-mock`, undefined, 401],
    ['put', `/app-audit/${id}/file?rev=1-mock`, 'content', 403],
    ['delete', `/app-audit/${id}/file?rev=1-mock`, undefined, 403],
    ['put', `/app-audit/${id}-new`, record, 401],
    ['put', '/app-audit/Child:1', { name: 'x' }, 401],
    ['put', `/app/${id}`, record, 401],
  ])('refuses %s %s', async (method, path, body, status) => {
    await send(method, path, body).expect(status);

    expect(writes()).toEqual([]);
  });

  it.each([
    ['app-audit', undefined],
    ['app-audit', false],
    ['app', undefined],
  ])(
    'refuses all docs of the audit log in %s/_bulk_docs (new_edits: %s)',
    async (db, new_edits) => {
      const docs = [
        changed,
        { _id: id, _rev: '1-mock', _deleted: true },
        { ...record, _id: `${id}-new`, _rev: '1-new' },
      ];

      const { body } = await send('post', `/${db}/_bulk_docs`, {
        new_edits,
        docs,
      }).expect(201);

      expect(body).toEqual(
        docs.map((doc) =>
          expect.objectContaining({ id: doc._id, error: 'forbidden' }),
        ),
      );
      expect(writes()).toEqual([]);
    },
  );

  it('can be read with the permission for it', async () => {
    const { body } = await send('get', `/app-audit/${id}`).expect(200);

    expect(body).toMatchObject(record);
  });

  // the second path is handled like any other doc, not as a design doc
  it.each(['/app-audit/_design/index', '/app-audit/_design%2Findex'])(
    'accepts an index, but no validation function that could block new records: %s',
    async (path) => {
      const views = { by_user: { map: 'function (doc) {}' } };
      const { body } = await send('put', path, { views }).expect(200);

      const blocking = {
        _rev: body.rev,
        views,
        validate_doc_update: 'function () { throw { forbidden: "" }; }',
      };
      const { status } = await send('put', path, blocking);

      expect([401, 403]).toContain(status);
      expect(writes()).toHaveLength(1);
    },
  );
});
