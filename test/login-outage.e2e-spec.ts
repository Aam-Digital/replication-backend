import { JwtService } from '@nestjs/jwt';
import { generateKeyPairSync } from 'crypto';
import request from 'supertest';
import { basicAuth, startTestApp, TestContext } from './utils/test-app';

describe('Login while CouchDB or Keycloak is unavailable (e2e)', () => {
  let ctx: TestContext;
  // the Keycloak of the test app is not reachable
  const bearer = `Bearer ${new JwtService().sign(
    { username: 'user' },
    {
      algorithm: 'RS256',
      keyid: 'key',
      privateKey: generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      }).privateKey,
    },
  )}`;

  beforeAll(async () => {
    ctx = await startTestApp();
  });

  afterAll(() => ctx.stop());

  it.each(['/_session', '/app/_changes', '/app/Child:1'])(
    'answers a Bearer token with 503 on GET %s if the login keys cannot be fetched',
    (path) =>
      request(ctx.app.getHttpServer())
        .get(path)
        .set('Authorization', bearer)
        .expect(503),
  );

  it('answers a malformed Bearer token with 401', () =>
    request(ctx.app.getHttpServer())
      .get('/app/_changes')
      .set('Authorization', 'Bearer not.a.token')
      .expect(401));

  it('answers wrong passwords with 401, but 502 if CouchDB is unavailable', async () => {
    const server = ctx.app.getHttpServer();
    const basicLogin = () =>
      request(server)
        .get('/app/_changes')
        .set(...basicAuth('user', 'wrong'));
    const bodyLogin = () =>
      request(server).post('/_session').send({ name: 'user', password: 'x' });

    await basicLogin().expect(401);
    await bodyLogin().expect(401);

    await ctx.couch.stop();
    await basicLogin().expect(502);
    const res = await bodyLogin().expect(502);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});
