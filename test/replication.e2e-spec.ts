import request from 'supertest';
import { basicAuth, startTestApp, TestContext } from './utils/test-app';

/** the doc ids of a `_bulk_get` response */
function resultIds(res: request.Response): string[] {
  return res.body.results.map((r: { id: string }) => r.id);
}

/**
 * E2E tests for the replication / bulk endpoints (_changes, _bulk_get,
 * _all_docs, _bulk_docs, _find), running the full AppModule against a
 * mocked CouchDB and asserting permission filtering behavior.
 */
describe('Replication endpoints (e2e)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestApp((couch) => {
      couch.putDoc('app', { _id: 'Child:1', name: 'child one' });
      couch.putDoc('app', { _id: 'Child:2', name: 'child two' });
      couch.putDoc('app', { _id: 'School:1', name: 'school one' });
      couch.putDoc('app', {
        _id: 'Note:1',
        subject: 'authored',
        authors: ['user'],
      });
      couch.putDoc('app', {
        _id: 'Note:2',
        subject: 'foreign',
        authors: ['someone-else'],
      });
      couch.putDoc('app', { _id: 'Event:1', title: 'open' });
      couch.putDoc('app', { _id: 'Event:2', title: 'closed', internal: true });
      couch.putDoc('app', { _id: '_design/some-view', views: {} });
      couch.putDoc('app', { _id: 'Child:deleted' });
      couch.deleteDoc('app', 'Child:deleted');
      couch.putDoc('app', { _id: 'School:deleted' });
      couch.deleteDoc('app', 'School:deleted');
      couch.putDoc('app', {
        _id: 'School:deleted-with-content',
        _deleted: true,
        name: 'school',
      });
    });
  });

  afterAll(() => ctx.stop());

  describe('GET /:db/_changes', () => {
    it('returns only permitted changes and reports lost permissions', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/app/_changes')
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);

      const ids = res.body.results.map((r: { id: string }) => r.id);
      expect(ids).toContain('Child:1');
      expect(ids).toContain('Child:2');
      expect(ids).toContain('Note:1');
      expect(ids).toContain('Child:deleted'); // tombstones pass through
      expect(ids).toContain('Config:Permissions'); // readable via managed system defaults
      expect(ids).not.toContain('School:1');
      expect(ids).not.toContain('Note:2');
      expect(ids).not.toContain('_design/some-view'); // filtered prefix

      // notifies the client to purge docs it may no longer access
      expect(res.body.lostPermissions).toContain('School:1');
      expect(res.body.lostPermissions).toContain('Note:2');
      expect(res.body.lostPermissions).not.toContain('_design/some-view');

      expect(res.body.pending).toBe(0);
      expect(res.body.last_seq).toBeDefined();
    });

    it('omits doc content unless include_docs is requested', async () => {
      const withoutDocs = await request(ctx.app.getHttpServer())
        .get('/app/_changes')
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);
      for (const result of withoutDocs.body.results) {
        expect(result.doc).toBeUndefined();
      }

      const withDocs = await request(ctx.app.getHttpServer())
        .get('/app/_changes?include_docs=true')
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);
      const child = withDocs.body.results.find(
        (r: { id: string }) => r.id === 'Child:1',
      );
      expect(child.doc).toMatchObject({ _id: 'Child:1', name: 'child one' });
    });

    it('respects the limit parameter and reports remaining as pending', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/app/_changes?limit=1')
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);
      expect(res.body.results).toHaveLength(1);
      expect(res.body.pending).toBeGreaterThan(0);
    });

    it('continues from the returned last_seq', async () => {
      const first = await request(ctx.app.getHttpServer())
        .get('/app/_changes?limit=1')
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);
      const second = await request(ctx.app.getHttpServer())
        .get(`/app/_changes?since=${first.body.last_seq}`)
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);
      const firstIds = first.body.results.map((r: { id: string }) => r.id);
      const secondIds = second.body.results.map((r: { id: string }) => r.id);
      for (const id of firstIds) {
        expect(secondIds).not.toContain(id);
      }
    });

    it('returns everything for admin users', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/app/_changes')
        .set(...basicAuth('admin', 'admin-pw'))
        .expect(200);
      const ids = res.body.results.map((r: { id: string }) => r.id);
      expect(ids).toContain('School:1');
      expect(ids).toContain('Note:2');
      expect(res.body.lostPermissions).toEqual([]);
    });

    it('rejects invalid credentials instead of answering as anonymous user', async () => {
      await request(ctx.app.getHttpServer())
        .get('/app/_changes')
        .set(...basicAuth('user', 'wrong-pw'))
        .expect(401);
      await request(ctx.app.getHttpServer())
        .get('/app/_changes')
        .set('Authorization', 'Bearer invalid-token')
        .expect(401);

      const invalidCookie = await request(ctx.app.getHttpServer())
        .get('/app/_changes')
        .set('Cookie', 'access_token=invalid-token')
        .expect(401);
      // the httpOnly cookie is cleared, so the client can continue anonymously
      expect(invalidCookie.headers['set-cookie']?.[0]).toMatch(
        /^access_token=;.*Expires=Thu, 01 Jan 1970/,
      );
    });

    it('does not report lost permissions to anonymous users', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/app/_changes')
        .expect(200);
      const ids = res.body.results.map((r: { id: string }) => r.id);
      expect(ids).not.toContain('Child:1');
      expect(res.body.lostPermissions).toEqual([]);
    });

    it('reports an upstream failure as an error status, not as an empty success', async () => {
      ctx.couch.truncateNextChanges = true;

      const res = await request(ctx.app.getHttpServer())
        .get('/app/_changes')
        .set(...basicAuth('admin', 'admin-pw'));

      // a cut-short CouchDB response must not reach the client as a 2xx: it
      // would be indistinguishable from a response without any changes
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.body.results).toBeUndefined();
    });
  });

  describe('POST /:db/_bulk_get', () => {
    it('filters out non-permitted docs and empty results', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/app/_bulk_get')
        .set(...basicAuth('user', 'user-pw'))
        .send({
          docs: [
            { id: 'Child:1' },
            { id: 'School:1' },
            { id: 'Note:1' },
            { id: 'Note:2' },
            { id: '_design/some-view' },
          ],
        })
        .expect(200);

      const ids = res.body.results.map((r: { id: string }) => r.id);
      expect(ids).toEqual(['Child:1', 'Note:1']);
      const childResult = res.body.results[0];
      expect(childResult.docs[0].ok).toMatchObject({ _id: 'Child:1' });
    });

    it('passes through error entries for missing docs', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/app/_bulk_get')
        .set(...basicAuth('user', 'user-pw'))
        .send({ docs: [{ id: 'Child:does-not-exist' }] })
        .expect(200);
      expect(res.body.results).toHaveLength(1);
      expect(res.body.results[0].docs[0].error).toMatchObject({
        error: 'not_found',
      });
    });

    it('returns deletions without content to anyone, others only with read permission', async () => {
      const docs = [
        { id: 'Child:deleted' },
        { id: 'School:deleted' },
        { id: 'School:deleted-with-content' },
      ];
      // the query params of a PouchDB replication
      const bulkGet = () =>
        request(ctx.app.getHttpServer())
          .post('/app/_bulk_get?revs=true&latest=true')
          .send({ docs });

      const asUser = await bulkGet()
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);
      expect(resultIds(asUser)).toEqual(['Child:deleted', 'School:deleted']);
      expect(asUser.body.results[1].docs[0].ok).toMatchObject({
        _deleted: true,
        _revisions: expect.anything(),
      });

      const anonymous = await bulkGet().expect(200);
      expect(resultIds(anonymous)).toEqual(['Child:deleted', 'School:deleted']);

      const asAdmin = await bulkGet()
        .set(...basicAuth('admin', 'admin-pw'))
        .expect(200);
      expect(resultIds(asAdmin)).toEqual(docs.map((d) => d.id));
    });
  });

  describe('POST /:db/_all_docs', () => {
    it('filters rows by read permission when include_docs is set', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/app/_all_docs?include_docs=true')
        .set(...basicAuth('user', 'user-pw'))
        .send({ keys: ['Child:1', 'School:1', 'Note:1', 'Note:2'] })
        .expect(200);
      const ids = res.body.rows.map((r: { id: string }) => r.id);
      expect(ids).toEqual(['Child:1', 'Note:1']);
    });

    it('passes through error rows for unknown keys', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/app/_all_docs?include_docs=true')
        .set(...basicAuth('user', 'user-pw'))
        .send({ keys: ['Child:1', 'Child:does-not-exist'] })
        .expect(200);
      expect(res.body.rows).toHaveLength(2);
      expect(res.body.rows[1]).toMatchObject({
        key: 'Child:does-not-exist',
        error: 'not_found',
      });
    });

    // TODO: fix filterAllDocsResponse to apply permission checks even when include_docs is absent,
    // so that unauthorized doc IDs/revs are not leaked as bare metadata rows.
    // After the fix, update the expectation below to exclude 'School:1'.
    it('keeps rows without doc content when include_docs is not set', async () => {
      // current behavior: only the doc body is permission-checked,
      // bare rows (id + rev) pass through except for ignored prefixes
      const res = await request(ctx.app.getHttpServer())
        .post('/app/_all_docs')
        .set(...basicAuth('user', 'user-pw'))
        .send({ keys: ['Child:1', 'School:1', '_design/some-view'] })
        .expect(200);
      const ids = res.body.rows.map((r: { id: string }) => r.id);
      expect(ids).toEqual(['Child:1', 'School:1']);
    });
  });

  describe('GET /:db/_all_docs', () => {
    it('aborts the response instead of sending valid-looking partial JSON when CouchDB fails mid-stream', async () => {
      ctx.couch.truncateNextAllDocs = true;

      // the connection is cut after the first forwarded bytes, so the client
      // must see a network error rather than a complete 200 response
      await expect(
        request(ctx.app.getHttpServer())
          .get('/app/_all_docs?include_docs=true')
          .set(...basicAuth('admin', 'admin-pw')),
      ).rejects.toThrow(/aborted|socket hang up|ECONNRESET/i);
    });

    it('answers with an error status when CouchDB sends an unusable body', async () => {
      ctx.couch.malformNextAllDocs = true;

      // nothing was forwarded yet, so the client must get a status rather than
      // an aborted connection it cannot distinguish from a network glitch
      const res = await request(ctx.app.getHttpServer())
        .get('/app/_all_docs?include_docs=true')
        .set(...basicAuth('admin', 'admin-pw'));

      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.body.rows).toBeUndefined();
    });

    it('filters all database rows by read permission', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/app/_all_docs?include_docs=true')
        .set(...basicAuth('user', 'user-pw'))
        .expect(200);
      const ids = res.body.rows.map((r: { id: string }) => r.id);
      expect(ids).toContain('Child:1');
      expect(ids).toContain('Note:1');
      expect(ids).not.toContain('School:1');
      expect(ids).not.toContain('Note:2');
      expect(ids).not.toContain('_design/some-view');
    });
  });

  describe('POST /:db/_bulk_docs', () => {
    const forwardedIds = () =>
      ctx.couch
        .requestsFor('POST', '/app/_bulk_docs')
        .map((r) => (r.body as { docs: { _id: string }[] }).docs)
        .flat()
        .map((d) => d._id);

    it('forwards only permitted writes and reports the others as forbidden', async () => {
      ctx.couch.clearRequestLog();
      const note1 = ctx.couch.dbs.get('app')!.get('Note:1')!;
      const note2 = ctx.couch.dbs.get('app')!.get('Note:2')!;
      const res = await request(ctx.app.getHttpServer())
        .post('/app/_bulk_docs')
        .set(...basicAuth('user', 'user-pw'))
        .send({
          docs: [
            { _id: 'Child:bulk-new', name: 'created via bulk' }, // create permitted
            { _id: 'School:bulk-new', name: 'no create permission' },
            { ...note1, bulkEdited: true }, // update permitted (author)
            { ...note2, subject: 'bulk hijacked' }, // update denied
          ],
        })
        .expect(201);

      expect(forwardedIds()).toEqual(['Child:bulk-new', 'Note:1']);

      // one result per submitted doc, in the submitted order
      expect(res.body).toEqual([
        expect.objectContaining({ ok: true, id: 'Child:bulk-new' }),
        expect.objectContaining({ id: 'School:bulk-new', error: 'forbidden' }),
        expect.objectContaining({ ok: true, id: 'Note:1' }),
        expect.objectContaining({ id: 'Note:2', error: 'forbidden' }),
      ]);

      expect(ctx.couch.dbs.get('app')!.get('School:bulk-new')).toBeUndefined();
      expect(ctx.couch.dbs.get('app')!.get('Note:2')).toMatchObject({
        subject: 'foreign',
      });
    });

    it('reports only denied docs as forbidden for a replication write', async () => {
      ctx.couch.clearRequestLog();
      const note2 = ctx.couch.dbs.get('app')!.get('Note:2')!;
      const res = await request(ctx.app.getHttpServer())
        .post('/app/_bulk_docs')
        .set(...basicAuth('user', 'user-pw'))
        .send({
          new_edits: false,
          docs: [
            { _id: 'Child:replicated', _rev: '1-a', name: 'pushed' },
            { ...note2, _rev: '9-z', subject: 'replicated hijack' },
            { _id: '_design/local-index', _rev: '1-b', views: {} },
          ],
        })
        .expect(201);

      expect(forwardedIds()).toEqual(['Child:replicated']);
      expect(res.body).toContainEqual(
        expect.objectContaining({
          id: 'Note:2',
          rev: '9-z',
          error: 'forbidden',
        }),
      );
      // non-replicable docs are ignored without a result
      expect(res.body.map((r: { id: string }) => r.id)).not.toContain(
        '_design/local-index',
      );
    });
  });

  describe('POST /:db/_find', () => {
    it('filters query results by read permission', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/app/_find')
        .set(...basicAuth('user', 'user-pw'))
        .send({ selector: { subject: 'authored' } })
        .expect(200);
      expect(res.body.docs.map((d: { _id: string }) => d._id)).toEqual([
        'Note:1',
      ]);

      const denied = await request(ctx.app.getHttpServer())
        .post('/app/_find')
        .set(...basicAuth('user', 'user-pw'))
        .send({ selector: { subject: 'foreign' } })
        .expect(200);
      expect(denied.body.docs).toEqual([]);
    });

    const find = (fields: unknown) =>
      request(ctx.app.getHttpServer())
        .post('/app/_find')
        .set(...basicAuth('user', 'user-pw'))
        .send({ selector: {}, fields });

    it('applies `fields` after checking the permissions on the full doc', async () => {
      const res = await find(['subject']).expect(200);
      // `Note` is only readable for its `authors`
      expect(res.body.docs).toContainEqual({ subject: 'authored' });
      expect(res.body.docs).not.toContainEqual({ subject: 'foreign' });

      const invalid = await find('subject').expect(400);
      expect(invalid.body.error).toBe('invalid_fields');
    });

    it('applies the conditions of an inverted rule if `fields` omits their field', async () => {
      const res = await find(['_id', 'title']).expect(200);
      // `Event` is readable unless it is `internal`
      expect(
        res.body.docs.filter((d: { _id: string }) =>
          d._id.startsWith('Event:'),
        ),
      ).toEqual([{ _id: 'Event:1', title: 'open' }]);
    });

    it('rejects a request without a body', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/app/_find')
        .set(...basicAuth('user', 'user-pw'))
        .expect(400);
      expect(res.body.error).toBe('bad_request');
    });
  });

  describe('POST /:db/_revs_diff', () => {
    it('requires authentication', async () => {
      await request(ctx.app.getHttpServer())
        .post('/app/_revs_diff')
        .send({ 'Child:1': ['1-mock'] })
        .expect(401);
      await request(ctx.app.getHttpServer())
        .post('/app/_revs_diff')
        .set(...basicAuth('user', 'user-pw'))
        .send({ 'Child:1': ['1-mock'] })
        .expect(201);
    });
  });
});
