import request from 'supertest';
import { ATTACHMENT_CLEANUP_DELAY_MS } from '../src/couchdb/attachment-cleanup.service';
import {
  basicAuth,
  startTestApp,
  TestContext,
  waitFor,
} from './utils/test-app';

/**
 * E2E tests for the bulk and replication endpoints on an attachments db, which
 * check the permission rules against the entity of each attachments document.
 */
describe('Bulk endpoints on an attachments db (e2e)', () => {
  let ctx: TestContext;
  const user = basicAuth('user', 'user-pw');
  const admin = basicAuth('admin', 'admin-pw');

  /**
   * For `user`: Child:1 is readable, School:1 is not, Note:1 only through the
   * `authors` condition on the entity, and Child:9 has no entity.
   */
  const ids = ['Child:1', 'Child:9', 'Note:1', 'School:1'];
  const readableIds = ['Child:1', 'Note:1'];

  beforeAll(async () => {
    ctx = await startTestApp((couch) => {
      couch.putDoc('app', { _id: 'Child:1', name: 'child one' });
      couch.putDoc('app', { _id: 'School:1', name: 'school one' });
      couch.putDoc('app', { _id: 'Note:1', authors: ['user'] });
      for (const _id of ids) {
        couch.putDoc('app-attachments', { _id, 'attachment:file': 'data' });
      }
    });
  });

  afterAll(() => ctx.stop());

  const server = () => ctx.app.getHttpServer();

  it.each<[string, () => Promise<string[]>]>([
    [
      'GET _all_docs',
      async () =>
        (
          await request(server())
            .get('/app-attachments/_all_docs?include_docs=true')
            .set(...user)
            .expect(200)
        ).body.rows.map((row: { id: string }) => row.id),
    ],
    [
      'POST _all_docs',
      async () =>
        (
          await request(server())
            .post('/app-attachments/_all_docs?include_docs=true')
            .set(...user)
            .send({ keys: ids })
            .expect(200)
        ).body.rows.map((row: { id: string }) => row.id),
    ],
    [
      '_bulk_get',
      async () =>
        (
          await request(server())
            .post('/app-attachments/_bulk_get')
            .set(...user)
            .send({ docs: ids.map((id) => ({ id })) })
            .expect(200)
        ).body.results.map((result: { id: string }) => result.id),
    ],
    [
      '_find',
      async () =>
        (
          await request(server())
            .post('/app-attachments/_find')
            .set(...user)
            .send({ selector: {} })
            .expect(200)
        ).body.docs.map((doc: { _id: string }) => doc._id),
    ],
    [
      '_changes',
      async () =>
        (
          await request(server())
            .get('/app-attachments/_changes?include_docs=true')
            .set(...user)
            .expect(200)
        ).body.results.map((change: { id: string }) => change.id),
    ],
  ])('%s returns only docs whose entity the user may read', async (_, read) => {
    const ids: string[] = await read();
    ids.sort((a, b) => a.localeCompare(b));
    expect(ids).toEqual(readableIds);
  });

  it('_bulk_docs writes only docs whose entity the user may create or update', async () => {
    const newIds = ['Child:10', 'Child:90', 'Note:10', 'School:10'];
    for (const _id of ['Child:10', 'Note:10', 'School:10']) {
      ctx.couch.putDoc('app', { _id, authors: ['user'] });
    }
    ctx.couch.clearRequestLog();

    await request(server())
      .post('/app-attachments/_bulk_docs')
      .set(...user)
      .send({ new_edits: true, docs: newIds.map((_id) => ({ _id })) })
      .expect(201);

    const forwarded = ctx.couch.requestsFor(
      'POST',
      '/app-attachments/_bulk_docs',
    )[0].body as { docs: { _id: string }[] };
    // Child may be created, Note updated by its authors, School not at all,
    // and Child:90 has no entity
    expect(forwarded.docs.map((doc) => doc._id)).toEqual([
      'Child:10',
      'Note:10',
    ]);
  });

  it('deletes the attachments doc some time after its entity was deleted', async () => {
    const _id = 'Child:20';
    ctx.couch.putDoc('app', { _id });
    ctx.couch.putDoc('app-attachments', { _id, 'attachment:file': 'data' });
    const attachmentsDoc = () => ctx.couch.dbs.get('app-attachments')?.get(_id);

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await request(server())
        .delete(`/app/${_id}`)
        .set(...admin)
        .expect(200);
      expect(attachmentsDoc()?._deleted).toBeFalsy();
      jest.advanceTimersByTime(ATTACHMENT_CLEANUP_DELAY_MS);
    } finally {
      jest.useRealTimers();
    }

    await waitFor(() => !!attachmentsDoc()?._deleted);
  });

  it('_bulk_docs writes nothing if the lookup of existing docs returns an unusable body', async () => {
    ctx.couch.clearRequestLog();
    ctx.couch.malformNextAllDocs = true;

    await request(server())
      .post('/app-attachments/_bulk_docs')
      .set(...admin)
      .send({ new_edits: false, docs: [{ _id: 'Child:1' }] })
      .expect(502);

    expect(
      ctx.couch.requestsFor('POST', '/app-attachments/_bulk_docs'),
    ).toHaveLength(0);
    expect(ctx.couch.dbs.get('app-attachments')?.get('Child:1')).toHaveProperty(
      ['attachment:file'],
      'data',
    );
  });

  it('lists all docs to an admin, also those without an entity', async () => {
    const res = await request(server())
      .get('/app-attachments/_all_docs')
      .set(...admin)
      .expect(200);

    expect(res.body.rows.map((row: { id: string }) => row.id)).toEqual(
      expect.arrayContaining(ids),
    );
  });
});
