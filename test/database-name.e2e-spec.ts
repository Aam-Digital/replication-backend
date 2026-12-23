import request from 'supertest';
import { basicAuth, startTestApp, TestContext } from './utils/test-app';

/**
 * Anything but the regular name of a database is refused on every `:db` route:
 * permission checks compare names literally, and a leading `_` marks CouchDB's
 * system databases and server endpoints.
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

  // `%252D` reaches this server as the literal text `%2D`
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
      expect(res.body.error).toBe('illegal_database_name');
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

  describe('names starting with an underscore', () => {
    /** requests CouchDB received, without logins and the app's own reads of `app` */
    function couchRequests(): string[] {
      return ctx.couch.requests
        .map((r) => `${r.method} ${r.url}`)
        .filter((r) => !/^\w+ \/(_session|app)\b/.test(r));
    }

    describe.each<[string, [string, string] | undefined]>([
      ['anonymous', undefined],
      ['logged-in', basicAuth('admin', 'admin-pw')],
    ])('for %s users', (_case, auth) => {
      it.each([
        ['GET', '/_all_dbs'],
        ['HEAD', '/_all_dbs'],
        ['GET', '/_up/x'],
        ['GET', '/_users'],
        ['GET', '/_users/_all_docs'],
        ['GET', '/_users/org.couchdb.user:x'],
        ['PUT', '/_users/org.couchdb.user:x'],
        ['POST', '/_users/_bulk_docs'],
        ['GET', '/_node/_local/x'],
        ['PUT', '/_node/_local/x'],
        ['GET', '/_node/_local%2Fx'],
        ['GET', '/%5Fnode/_local/x'],
        ['POST', '/admin/clear_local/_users'],
      ])('refuses %s %s without forwarding it', async (method, path) => {
        const req = request(ctx.app.getHttpServer())[
          method.toLowerCase() as 'get'
        ](path);
        if (auth) req.set(...auth);
        await req
          .send(method === 'GET' || method === 'HEAD' ? undefined : {})
          .expect(400);

        expect(couchRequests()).toEqual([]);
      });
    });

    it.each(['/', '/_session', '/_features'])(
      "still answers this server's own endpoint %s",
      async (path) => {
        await request(ctx.app.getHttpServer())
          .get(path)
          .set(...basicAuth('user', 'user-pw'))
          .expect(200);
      },
    );
  });

  describe('the health check /_up', () => {
    afterEach(() => (ctx.couch.up = true));

    it.each([
      ['get', true, 200],
      ['head', true, 200],
      ['get', false, 404],
      ['head', false, 404],
    ] as const)(
      'answers an anonymous %s with CouchDB ready: %s as %s',
      async (method, up, status) => {
        ctx.couch.up = up;

        const res = await request(ctx.app.getHttpServer())
          [method]('/_up')
          .expect(status);
        if (method === 'get') {
          expect(res.body).toEqual(
            up ? { status: 'ok' } : { status: 'maintenance_mode' },
          );
        }
      },
    );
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
