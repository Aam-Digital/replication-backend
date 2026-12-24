import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { basicAuth, startTestApp, TestContext } from './utils/test-app';

/**
 * E2E tests for session handling and single-document CRUD,
 * running the full AppModule against a mocked CouchDB.
 */
describe('Session & document endpoints (e2e)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestApp((couch) => {
      couch.putDoc('app', { _id: 'Child:1', name: 'child one' });
      couch.putDoc('app', { _id: 'School:1', name: 'school one' });
      couch.putDoc('app', {
        _id: 'Note:1',
        subject: 'authored note',
        authors: ['user'],
      });
      couch.putDoc('app', {
        _id: 'Note:2',
        subject: 'foreign note',
        authors: ['someone-else'],
      });
      couch.putDoc('app', { _id: 'Aggregate:1', total: 5 });
    });
  });

  afterAll(() => ctx.stop());

  describe('/_session', () => {
    it('POST logs in with body credentials and sets no cookie', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/_session')
        .send({ name: 'user', password: 'user-pw' })
        .expect(201);
      expect(res.body).toMatchObject({ name: 'user', roles: ['user_app'] });
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('POST rejects invalid credentials', () => {
      return request(ctx.app.getHttpServer())
        .post('/_session')
        .send({ name: 'user', password: 'wrong' })
        .expect(401);
    });

    it('GET returns the user info for basic auth', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/_session')
        .set(...basicAuth('admin', 'admin-pw'))
        .expect(200);
      expect(res.body).toEqual({
        ok: true,
        userCtx: { name: 'admin', roles: ['admin_app'] },
      });
    });

    it('GET accepts basic auth with colons in the password', async () => {
      ctx.couch.addUser('colon-user', 'ab:cd:ef', ['user_app']);
      const res = await request(ctx.app.getHttpServer())
        .get('/_session')
        .set(...basicAuth('colon-user', 'ab:cd:ef'))
        .expect(200);
      expect(res.body.userCtx).toEqual({
        name: 'colon-user',
        roles: ['user_app'],
      });
    });

    it('DELETE clears a cookie left in the browser', async () => {
      const res = await request(ctx.app.getHttpServer())
        .delete('/_session')
        .expect(200);
      expect(res.headers['set-cookie']?.[0]).toMatch(/^access_token=;/);
    });

    describe('with a correctly signed auth cookie of an admin', () => {
      const bearer: [string, string] = [
        'Authorization',
        'Bearer invalid-token',
      ];

      it.each([
        ['nothing else', '/_session', undefined, 200, undefined],
        ['nothing else', '/app/_local/x', undefined, 401, undefined],
        ['valid Basic', '/_session', basicAuth('user', 'user-pw'), 200, 'user'],
        ['wrong Basic', '/_session', basicAuth('user', 'no'), 401, undefined],
        ['an invalid Bearer', '/_session', bearer, 401, undefined],
      ] as const)(
        'ignores the cookie next to %s (GET %s)',
        async (_name, path, auth, status, user) => {
          const token = new JwtService({
            secret: process.env.JWT_SECRET,
          }).sign({ sub: 'admin-id', name: 'admin', roles: ['admin_app'] });
          const req = request(ctx.app.getHttpServer())
            .get(path)
            .set('Cookie', `access_token=${token}`);
          if (auth) {
            req.set(...auth);
          }

          const res = await req.expect(status);
          expect(res.body.userCtx?.name).toBe(user);
        },
      );
    });

    it('GET without auth returns ok without user context', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/_session')
        .expect(200);
      expect(res.body.userCtx ?? null).toBeNull();
    });

    it('caches basic auth logins instead of hitting CouchDB per request', async () => {
      ctx.couch.addUser('burst-user', 'burst-pw', ['user_app']);
      ctx.couch.clearRequestLog();

      for (let i = 0; i < 3; i++) {
        await request(ctx.app.getHttpServer())
          .get('/_session')
          .set(...basicAuth('burst-user', 'burst-pw'))
          .expect(200);
      }

      expect(ctx.couch.sessionRequestCount).toBe(1);
    });

    it('does not authenticate a wrong password after a cached login', async () => {
      ctx.couch.addUser('cache-victim', 'right-pw', ['user_app']);
      await request(ctx.app.getHttpServer())
        .get('/_session')
        .set(...basicAuth('cache-victim', 'right-pw'))
        .expect(200);

      // invalid credentials are rejected, not treated as anonymous
      await request(ctx.app.getHttpServer())
        .get('/_session')
        .set(...basicAuth('cache-victim', 'wrong-pw'))
        .expect(401);
    });
  });

  describe('GET /:db/:docId', () => {
    it('returns a document the user has read permission for', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/app/Child:1')
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);
      expect(res.body).toMatchObject({ _id: 'Child:1', name: 'child one' });
    });

    it('returns a document matching a condition rule with user variable', () => {
      return request(ctx.app.getHttpServer())
        .get('/app/Note:1')
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);
    });

    it('rejects a document failing the condition rule', () => {
      return request(ctx.app.getHttpServer())
        .get('/app/Note:2')
        .set(...basicAuth('user', 'user-pw'))
        .expect(401);
    });

    it('rejects a document type without any rule', () => {
      return request(ctx.app.getHttpServer())
        .get('/app/School:1')
        .set(...basicAuth('user', 'user-pw'))
        .expect(401);
    });

    it('grants admin access to any document', () => {
      return request(ctx.app.getHttpServer())
        .get('/app/School:1')
        .set(...basicAuth('admin', 'admin-pw'))
        .expect(200);
    });

    it('serves public rules to anonymous users', async () => {
      await request(ctx.app.getHttpServer())
        .get('/app/Aggregate:1')
        .expect(200);
      await request(ctx.app.getHttpServer()).get('/app/Child:1').expect(401);
    });
  });

  describe('PUT /:db/:docId', () => {
    it('creates a document the user has create permission for', async () => {
      const res = await request(ctx.app.getHttpServer())
        .put('/app/Child:new')
        .set(...basicAuth('user', 'user-pw'))
        .send({ name: 'new child' })
        .expect(200);
      expect(res.body).toMatchObject({ ok: true, id: 'Child:new' });
      expect(ctx.couch.dbs.get('app')!.get('Child:new')).toMatchObject({
        name: 'new child',
      });
    });

    it('rejects creating a document without create permission', () => {
      return request(ctx.app.getHttpServer())
        .put('/app/School:new')
        .set(...basicAuth('user', 'user-pw'))
        .send({ name: 'new school' })
        .expect(401);
    });

    it('updates a document matching the condition rule', async () => {
      const existing = ctx.couch.dbs.get('app')!.get('Note:1')!;
      await request(ctx.app.getHttpServer())
        .put('/app/Note:1')
        .set(...basicAuth('user', 'user-pw'))
        .send({
          ...existing,
          subject: 'updated subject',
        })
        .expect(200);
      expect(ctx.couch.dbs.get('app')!.get('Note:1')).toMatchObject({
        subject: 'updated subject',
      });
    });

    it('rejects updating a document failing the condition rule', () => {
      const existing = ctx.couch.dbs.get('app')!.get('Note:2')!;
      return request(ctx.app.getHttpServer())
        .put('/app/Note:2')
        .set(...basicAuth('user', 'user-pw'))
        .send({ ...existing, subject: 'hijacked' })
        .expect(401);
    });
  });

  describe('DELETE /:db/:docId', () => {
    it.each(['delete', 'put'] as const)(
      'rejects deletion (%s) without delete permission',
      async (method) => {
        // user_app may read/update Note:1 but has no delete rule
        await request(ctx.app.getHttpServer())
          [method]('/app/Note:1')
          .set(...basicAuth('user', 'user-pw'))
          .send({ _deleted: true })
          .expect(401);
      },
    );

    it('allows admin to delete', async () => {
      ctx.couch.putDoc('app', { _id: 'School:to-delete' });
      await request(ctx.app.getHttpServer())
        .delete('/app/School:to-delete')
        .set(...basicAuth('admin', 'admin-pw'))
        .expect(200);
      expect(ctx.couch.dbs.get('app')!.get('School:to-delete')).toMatchObject({
        _deleted: true,
      });
    });
  });
});
