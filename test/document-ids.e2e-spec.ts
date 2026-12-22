import request from 'supertest';
import { basicAuth, startTestApp, TestContext } from './utils/test-app';

type Method = 'get' | 'put' | 'delete';
type Auth = 'user' | 'admin' | 'anonymous';

/**
 * E2E tests for how database names, document ids and attachment names from
 * request paths are passed on to CouchDB: each one has to address exactly one
 * database / document, however it is encoded in the request.
 */
describe('Database names and document ids in CouchDB URLs (e2e)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestApp((couch) => {
      couch.putDoc('app', { _id: 'Child:1' });
      couch.putDoc('app', { _id: 'Child:a/b' });
      couch.putDoc('app', { _id: 'Child:ü 1' });
      couch.putDoc('app', { _id: 'Child:1+2' });
      couch.putDoc('app', { _id: 'Note:1', authors: ['user'] });
      couch.putDoc('app-attachments', {
        _id: 'Child:1',
        'attachment:photo.jpg': 'photo-data',
      });
      couch.putDoc('app-attachments', { _id: 'Note:1' });
    });
  });

  afterAll(() => ctx.stop());

  function send(method: Method, url: string, auth: Auth = 'user') {
    const req = request(ctx.app.getHttpServer())[method](url);
    if (auth === 'user') req.set(...basicAuth('user', 'user-pw'));
    if (auth === 'admin') req.set(...basicAuth('admin', 'admin-pw'));
    return method === 'put' ? req.send({}) : req;
  }

  /** requests CouchDB received, without the ones of the app's own background tasks */
  function couchRequests(): string[] {
    return ctx.couch.requests
      .map((r) => `${r.method} ${r.url}`)
      .filter(
        (r) =>
          !/^\w+ \/(_session|_node\/|app\/(_changes|Config%3APermissions))/.test(
            r,
          ) &&
          // checkpoints are cleared with a delay after a permission change
          !/^(GET \/app\/_local_docs|DELETE \/app\/_local\/)/.test(r),
      );
  }

  beforeEach(() => ctx.couch.clearRequestLog());

  describe('dot segments', () => {
    it.each<[Method, string, Auth]>([
      ['delete', '/app-attachments/Note:1/%2E%2E', 'user'],
      ['delete', '/app-attachments/Note:1/.', 'user'],
      ['get', '/app-attachments/Child:1/%2E%2E', 'user'],
      ['put', '/app-attachments/Note:1/..', 'user'],
      ['delete', '/app-attachments/%2E%2E/photo.jpg', 'admin'],
      ['delete', '/app/%2E%2E', 'admin'],
      ['get', '/app/_design/%2E%2E', 'user'],
      ['get', '/app/_local/%2E', 'user'],
    ])(
      'rejects %s %s and only reads the checked entity',
      async (method, url, auth) => {
        await send(method, url, auth).expect(400);

        for (const forwarded of couchRequests()) {
          expect(forwarded).toMatch(
            /^(GET \/app\/(Note|Child)%3A1|POST \/app\/_all_docs\?include_docs=true)$/,
          );
        }
        // an entity lookup in bulk reads only the checked entity
        for (const lookup of ctx.couch.requestsFor('POST', '/app/_all_docs')) {
          expect(lookup.body).toEqual({
            keys: [expect.stringMatching(/^(Note|Child):1$/)],
          });
        }
      },
    );
  });

  describe('slashes in path parameters', () => {
    it.each<[Method, string, Auth, number, string]>([
      [
        'delete',
        '/app-attachments/Note:1/..%2F..%2Fapp',
        'user',
        404,
        'DELETE /app-attachments/Note%3A1/..%2F..%2Fapp',
      ],
      [
        'delete',
        '/app-attachments/Note:1/..%2F..%2F_users%2Forg.couchdb.user:x',
        'user',
        404,
        'DELETE /app-attachments/Note%3A1/..%2F..%2F_users%2Forg.couchdb.user%3Ax',
      ],
      [
        'delete',
        '/app-attachments/..%2Fapp/photo.jpg',
        'admin',
        404,
        'GET /app/..%2Fapp',
      ],
      [
        'delete',
        '/app/..%2F_users%2Forg.couchdb.user:x',
        'admin',
        404,
        'GET /app/..%2F_users%2Forg.couchdb.user%3Ax',
      ],
      [
        'get',
        '/app/_design/..%2F..%2F_users%2Forg.couchdb.user:x',
        'user',
        404,
        'GET /app/_design/..%2F..%2F_users%2Forg.couchdb.user%3Ax',
      ],
      [
        'get',
        '/app/_design/x/_view/..%2F..%2F..%2F_users',
        'user',
        404,
        'GET /app/_design/x/_view/..%2F..%2F..%2F_users',
      ],
      [
        'get',
        '/app/_local/..%2F..%2F_users%2Forg.couchdb.user:x',
        'user',
        404,
        'GET /app/_local/..%2F..%2F_users%2Forg.couchdb.user%3Ax',
      ],
      [
        'put',
        '/app/_local/..%2F..%2F_users%2Forg.couchdb.user:x',
        'user',
        200,
        'PUT /app/_local/..%2F..%2F_users%2Forg.couchdb.user%3Ax',
      ],
    ])(
      'keeps %s %s within one document',
      async (method, url, auth, status, lastForwarded) => {
        await send(method, url, auth).expect(status);

        expect(couchRequests().at(-1)).toBe(lastForwarded);
      },
    );

    it.each<[string, Auth]>([
      ['/_users%2Forg.couchdb.user:x', 'anonymous'],
      ['/app%2F..%2F_users/_all_docs', 'user'],
    ])('rejects a database name with a slash: %s', async (url, auth) => {
      await send('get', url, auth).expect(400);

      expect(couchRequests()).toEqual([]);
    });
  });

  describe('valid ids', () => {
    it.each([
      ['Child:a%2Fb', 'Child:a/b', '/app/Child%3Aa%2Fb'],
      ['Child:%C3%BC%201', 'Child:ü 1', '/app/Child%3A%C3%BC%201'],
      ['Child:1+2', 'Child:1+2', '/app/Child%3A1%2B2'],
    ])('reads document %s', async (urlId, docId, couchUrl) => {
      const res = await send('get', `/app/${urlId}`).expect(200);

      expect(res.body._id).toBe(docId);
      expect(couchRequests()).toEqual([`GET ${couchUrl}`]);
    });

    it('proxies an attachment with the path encoded from the checked ids', async () => {
      const res = await send('get', '/app-attachments/Child:1/photo.jpg')
        .buffer(true)
        .expect(200);

      expect(res.body.toString()).toBe('photo-data');
      expect(couchRequests().at(-1)).toBe(
        'GET /app-attachments/Child%3A1/photo.jpg',
      );
    });
  });
});
