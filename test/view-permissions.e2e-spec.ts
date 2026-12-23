import request from 'supertest';
import { basicAuth, startTestApp, TestContext } from './utils/test-app';

/** E2E tests for the permission checks on the rows of a view response. */
describe('View queries (e2e)', () => {
  let ctx: TestContext;
  const user = basicAuth('user', 'user-pw');
  const admin = basicAuth('admin', 'admin-pw');

  // `user` may read Child, and Note only as one of its authors
  const allIds = ['Child:1', 'School:1', 'Note:1', 'Note:2', 'Child:2'];
  const readableIds = ['Child:1', 'Note:1', 'Child:2'];

  beforeAll(async () => {
    ctx = await startTestApp((couch) => {
      for (const _id of allIds) {
        const authors = _id === 'Note:1' ? ['user'] : [];
        couch.putDoc('app', { _id, name: `name of ${_id}`, authors });
      }
      const rows = allIds.map((id) => ({
        id,
        key: `name of ${id}`,
        value: null as unknown,
      }));
      couch.views.set('app/index/by_name', { rows });
      couch.views.set('app/index/counted', { rows, reduced: rows.length });
      couch.views.set('app/index/linked', {
        rows: [
          { id: 'Child:1', key: 1, value: { _id: 'School:1' } },
          { id: 'School:1', key: 2, value: { _id: 'Child:1' } },
          { id: 'Child:1', key: 3, value: { _id: 'Child:2' } },
        ],
      });
    });
  });

  afterAll(() => ctx.stop());

  const query = (view: string, auth: [string, string]) =>
    request(ctx.app.getHttpServer())
      .get(`/app/_design/index/_view/${view}`)
      .set(...auth);

  it.each([
    ['', false],
    ['?include_docs=true', true],
    ['?include_docs=TRUE', true],
    ['?include_docs=false&include_docs=true', true],
    ['?include_docs[]=true', false],
    ['?limit=10', false],
    ['?limit=10&include_docs=True', true],
  ])(
    'by_name%s returns only rows of readable docs (with docs: %s)',
    async (params, withDocs) => {
      const { body } = await query(`by_name${params}`, user).expect(200);

      expect(body.rows.map((row: { id: string }) => row.id)).toEqual(
        readableIds,
      );
      expect(body.total_rows).toBe(allIds.length);
      expect(body.rows.map((row: object) => 'doc' in row)).toEqual(
        readableIds.map(() => withDocs),
      );
    },
  );

  it('pages through the readable rows by offset, without docs', async () => {
    const pages: string[][] = [];
    for (let skip = 0; skip < allIds.length;) {
      const { body } = await query(`by_name?limit=2&skip=${skip}`, user).expect(
        200,
      );
      pages.push(body.rows.map((row: { id: string }) => row.id));
      skip = body.offset + body.rows.length;
    }

    expect(pages).toEqual([['Child:1', 'Note:1'], ['Child:2']]);
  });

  it.each([
    ['linked', [1, 3]],
    ['linked?include_docs=true', [3]],
  ])(
    '%s checks the doc of the row and the returned doc',
    async (view, keys) => {
      const { body } = await query(view, user).expect(200);

      expect(body.rows.map((row: { key: number }) => row.key)).toEqual(keys);
    },
  );

  it.each(['', '?reduce=true', '?group=true', '?limit=1'])(
    'counted%s is only returned to a user who may read everything',
    async (params) => {
      await query(`counted${params}`, user).expect(403);

      const { body } = await query(`counted${params}`, admin).expect(200);
      expect(body.rows).toEqual([{ key: null, value: allIds.length }]);
    },
  );

  it('counted?reduce=false returns only rows of readable docs', async () => {
    const { body } = await query('counted?reduce=false', user).expect(200);

    expect(body.rows.map((row: { id: string }) => row.id)).toEqual(readableIds);
  });
});
