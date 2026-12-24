import { BaseExceptionFilter } from '@nestjs/core';
import { ClientRequest, request as httpRequest } from 'http';
import request from 'supertest';
import { AuditService } from '../src/audit/audit.service';
import {
  basicAuth,
  startTestApp,
  TestContext,
  waitFor,
} from './utils/test-app';

/**
 * E2E tests for the attachment endpoints, which check permissions on the
 * underlying entity and proxy the actual data transfer to CouchDB.
 */
describe('Attachment endpoints (e2e)', () => {
  let ctx: TestContext;
  let record: jest.SpyInstance;

  beforeAll(async () => {
    ctx = await startTestApp((couch) => {
      couch.putDoc('app', { _id: 'Child:1', name: 'child one' });
      couch.putDoc('app', { _id: 'School:1', name: 'school one' });
      couch.putDoc('app', {
        _id: 'Note:1',
        subject: 'authored',
        authors: ['user'],
      });
      couch.putDoc('app-attachments', {
        _id: 'Child:1',
        'attachment:photo': 'fake-binary-data',
      });
      couch.putDoc('app-attachments', {
        _id: 'School:1',
        'attachment:photo': 'secret-binary-data',
      });
      couch.putDoc('app-attachments', {
        _id: 'Note:1',
        'attachment:file': 'note-file-data',
      });
    });
  });

  afterAll(() => ctx.stop());

  beforeEach(() => {
    ctx.couch.clearRequestLog();
    record = jest.spyOn(ctx.app.get(AuditService), 'recordFileChange');
  });

  afterEach(() => record.mockRestore());

  it('streams an attachment the user may read', async () => {
    const res = await request(ctx.app.getHttpServer())
      .get('/app-attachments/Child:1/photo')
      .set(...basicAuth('user', 'user-pw'))
      .buffer(true)
      .expect(200);
    expect(res.body.toString()).toBe('fake-binary-data');
  });

  it('rejects reading attachments of entities without read permission', () => {
    return request(ctx.app.getHttpServer())
      .get('/app-attachments/School:1/photo')
      .set(...basicAuth('user', 'user-pw'))
      .expect(403);
  });

  it('rejects anonymous attachment access', () => {
    return request(ctx.app.getHttpServer())
      .get('/app-attachments/Child:1/photo')
      .expect(401);
  });

  it('uploads an attachment with internal credentials', async () => {
    await request(ctx.app.getHttpServer())
      .put('/app-attachments/Child:1/photo?rev=1-mock')
      .set(...basicAuth('user', 'user-pw'))
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('new-binary-data'))
      .expect(201);

    const forwarded = ctx.couch.requestsFor(
      'PUT',
      '/app-attachments/Child%3A1/photo',
    );
    expect(forwarded).toHaveLength(1);
    // the user's credentials are replaced with those of the internal db user
    const authHeader = forwarded[0].headers.authorization as string;
    expect(
      Buffer.from(authHeader.replace('Basic ', ''), 'base64').toString(),
    ).toBe('internal-admin:internal-admin-pw');
  });

  it('passes on the headers that describe an upload', async () => {
    const headers = {
      'content-type': 'image/png',
      'content-length': '10',
      'content-encoding': 'gzip',
      'if-match': '1-mock',
    };
    await request(ctx.app.getHttpServer())
      .put('/app-attachments/Child:1/photo')
      .set(...basicAuth('user', 'user-pw'))
      .set(headers)
      .send(Buffer.from('0123456789'))
      .expect(201);

    const [forwarded] = ctx.couch.requestsFor(
      'PUT',
      '/app-attachments/Child%3A1/photo',
    );
    expect(forwarded.headers).toMatchObject(headers);
  });

  it('records an upload with the revision from the response of CouchDB', async () => {
    const res = await request(ctx.app.getHttpServer())
      .put('/app-attachments/Child:1/photo')
      .set(...basicAuth('user', 'user-pw'))
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('new-binary-data'))
      .expect(201);

    await waitFor(() => record.mock.calls.length > 0);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      'app-attachments',
      'Child:1',
      'photo',
      res.body.rev,
      expect.objectContaining({ name: 'user' }),
    );
  });

  it('does not record a failed upload', async () => {
    ctx.couch.rejectNextUpload = true;

    await request(ctx.app.getHttpServer())
      .put('/app-attachments/Child:1/photo')
      .set(...basicAuth('user', 'user-pw'))
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('new-binary-data'))
      .expect(409);

    expect(record).not.toHaveBeenCalled();
  });

  describe('if the client disconnects', () => {
    let handleException: jest.SpyInstance;

    beforeAll(() => ctx.app.listen(0));

    beforeEach(() => {
      handleException = jest.spyOn(BaseExceptionFilter.prototype, 'catch');
    });

    afterEach(() => {
      ctx.couch.uploadDelay = 0;
      handleException.mockRestore();
    });

    /** start an upload that announces 10 bytes */
    function startUpload(): ClientRequest {
      const { port } = ctx.app.getHttpServer().address();
      const [header, credentials] = basicAuth('user', 'user-pw');
      const upload = httpRequest({
        port,
        method: 'PUT',
        path: '/app-attachments/Child:1/photo',
        headers: { [header]: credentials, 'content-length': 10 },
      });
      // the test closes the connection itself
      upload.on('error', () => undefined);
      return upload;
    }

    const uploads = () =>
      ctx.couch.requestsFor('PUT', '/app-attachments/Child%3A1/photo');

    it('records the upload if the file was already sent', async () => {
      ctx.couch.uploadDelay = 300;
      const upload = startUpload();
      upload.end('0123456789');
      await waitFor(() => uploads().length > 0);
      upload.destroy();

      await waitFor(() => record.mock.calls.length > 0);
      const { _rev } = ctx.couch.dbs.get('app-attachments')!.get('Child:1')!;
      expect(record).toHaveBeenCalledWith(
        'app-attachments',
        'Child:1',
        'photo',
        _rev,
        expect.objectContaining({ name: 'user' }),
      );
    });

    it('neither stores nor records an incomplete file', async () => {
      const before = ctx.couch.dbs.get('app-attachments')!.get('Child:1')!._rev;
      const upload = startUpload();
      upload.write('01234');
      await waitFor(() => uploads().length > 0);
      upload.destroy();
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(ctx.couch.dbs.get('app-attachments')!.get('Child:1')!._rev).toBe(
        before,
      );
      expect(record).not.toHaveBeenCalled();
      // an exception would be reported to Sentry
      expect(handleException).not.toHaveBeenCalled();
    });
  });

  it('deletes an attachment when user may update the entity', async () => {
    await request(ctx.app.getHttpServer())
      .delete('/app-attachments/Note:1/file')
      .set(...basicAuth('user', 'user-pw'))
      .expect(200);
    expect(
      ctx.couch.dbs.get('app-attachments')!.get('Note:1')!['attachment:file'],
    ).toBeUndefined();
  });

  it('rejects deleting attachments of entities without edit permission', () => {
    return request(ctx.app.getHttpServer())
      .delete('/app-attachments/School:1/photo')
      .set(...basicAuth('user', 'user-pw'))
      .expect(403);
  });
});

describe('Attachment endpoints with auditing (e2e)', () => {
  const originalAuditEnabled = process.env.AUDIT_ENABLED;
  let ctx: TestContext;

  beforeAll(async () => {
    process.env.AUDIT_ENABLED = 'true';
    ctx = await startTestApp((couch) => {
      // two revisions, because those of the mock have no hash: at revision 1, the
      // baseline would get the same id as the record of the first upload
      couch.putDoc('app', { _id: 'Child:1', name: 'child' });
      couch.putDoc('app', { _id: 'Child:1', name: 'child one' });
    });
  });

  afterAll(async () => {
    if (originalAuditEnabled === undefined) {
      delete process.env.AUDIT_ENABLED;
    } else {
      process.env.AUDIT_ENABLED = originalAuditEnabled;
    }
    await ctx.stop();
  });

  it('saves the details of an uploaded and a replaced file', async () => {
    for (const content of ['first', 'second file']) {
      await request(ctx.app.getHttpServer())
        .put('/app-attachments/Child:1/photo')
        .set(...basicAuth('admin', 'admin-pw'))
        .set('Content-Type', 'image/png')
        .send(Buffer.from(content))
        .expect(201);
    }

    const records = [...ctx.couch.dbs.get('app-audit')!.values()];
    const fileChange = {
      entityId: 'Child:1',
      database: 'app-attachments',
      operation: 'update',
      user: expect.objectContaining({ name: 'admin' }),
    };
    expect(records).toEqual([
      expect.objectContaining({
        entityId: 'Child:1',
        database: 'app',
        operation: 'baseline',
        diff: { _id: 'Child:1', name: 'child one' },
      }),
      expect.objectContaining({
        ...fileChange,
        rev: '1-mock',
        diff: {
          photo: [
            {
              content_type: 'image/png',
              length: 5,
              digest: expect.stringMatching(/^md5-/),
            },
          ],
        },
      }),
      expect.objectContaining({
        ...fileChange,
        rev: '2-mock',
        parentRev: '1-mock',
        diff: {
          photo: {
            length: [5, 11],
            digest: [
              expect.stringMatching(/^md5-/),
              expect.stringMatching(/^md5-/),
            ],
          },
        },
      }),
    ]);
  });
});
