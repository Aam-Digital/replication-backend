import request from 'supertest';
import { basicAuth, startTestApp, TestContext } from './utils/test-app';

/**
 * A database name that CouchDB would decode to a different database than the
 * one this server checked permissions for is refused on every `:db` route.
 */
describe('Database name in the route (e2e)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestApp((couch) => {
      couch.putDoc('app', { _id: 'Child:1', name: 'child one' });
      couch.putDoc('app-attachments', {
        _id: 'Child:1',
        'attachment:photo': 'fake-binary-data',
      });
    });
  });

  afterAll(() => ctx.stop());

  beforeEach(() => ctx.couch.clearRequestLog());

  /** requests forwarded to CouchDB for the requested (attachments) database */
  function forwardedRequests() {
    return ['GET', 'HEAD', 'PUT', 'POST', 'DELETE'].flatMap((method) =>
      ctx.couch
        .requestsFor(method, '/')
        .filter((r) => /attachments/i.test(r.url)),
    );
  }

  // `%252D` reaches this server as `%2D`, which CouchDB decodes to `-`
  const encodedDb = 'app%252Dattachments';

  it.each([
    ['GET', `/${encodedDb}`],
    ['GET', `/${encodedDb}/Child:1`],
    ['HEAD', `/${encodedDb}/Child:1`],
    ['PUT', `/${encodedDb}/Child:1`],
    ['DELETE', `/${encodedDb}/Child:1?rev=1-mock`],
    ['GET', `/${encodedDb}/Child:1/photo`],
    ['PUT', `/${encodedDb}/Child:1/photo?rev=1-mock`],
    ['DELETE', `/${encodedDb}/Child:1/photo?rev=1-mock`],
    ['POST', `/${encodedDb}/_bulk_docs`],
    ['POST', `/${encodedDb}/_bulk_get`],
    ['POST', `/${encodedDb}/_all_docs`],
    ['GET', `/${encodedDb}/_all_docs`],
    ['POST', `/${encodedDb}/_find`],
    ['POST', `/${encodedDb}/_index`],
    ['GET', `/${encodedDb}/_changes`],
    ['POST', `/${encodedDb}/_revs_diff`],
    ['GET', `/${encodedDb}/_local/checkpoint`],
    ['PUT', `/${encodedDb}/_local/checkpoint`],
    ['GET', `/${encodedDb}/_design/search`],
    ['GET', `/${encodedDb}/_design/search/_view/by_name`],
    ['POST', `/admin/clear_local/${encodedDb}`],
  ])('refuses %s %s without forwarding it', async (method, path) => {
    const res = await request(ctx.app.getHttpServer())
      [method.toLowerCase() as 'get'](path)
      .set(...basicAuth('admin', 'admin-pw'))
      .send(method === 'GET' || method === 'HEAD' ? undefined : {})
      .expect(400);

    if (method !== 'HEAD') {
      expect(res.body.message).toBe('illegal_database_name');
    }
    expect(forwardedRequests()).toEqual([]);
  });

  it.each([
    ['an encoded dash', 'app%252Dattachments'],
    ['an encoded trailing slash', 'app-attachments%2F'],
    ['an encoded slash', 'app%2F..%2Fapp-attachments'],
    ['upper case letters', 'App-attachments'],
  ])('refuses a database name with %s', async (_case, db) => {
    await request(ctx.app.getHttpServer())
      .get(`/${db}/Child:1`)
      .set(...basicAuth('admin', 'admin-pw'))
      .expect(400);
    expect(forwardedRequests()).toEqual([]);
  });

  it('accepts plain database names', async () => {
    await request(ctx.app.getHttpServer())
      .get('/app-attachments/Child:1')
      .set(...basicAuth('user', 'user-pw'))
      .expect(200);
    await request(ctx.app.getHttpServer())
      .get('/app/Child:1')
      .set(...basicAuth('user', 'user-pw'))
      .expect(200);
  });

  it('does not apply to an encoded document id', async () => {
    await request(ctx.app.getHttpServer())
      .get('/app/Child%2520x')
      .set(...basicAuth('admin', 'admin-pw'))
      .expect(404);
    expect(ctx.couch.requestsFor('GET', '/app/Child')).toHaveLength(1);
  });
});
