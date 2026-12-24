import { Test, TestingModule } from '@nestjs/testing';
import {
  buildCouchdbPath,
  CouchdbPath,
  CouchdbService,
} from './couchdb.service';
import { firstValueFrom, of, throwError } from 'rxjs';
import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { once } from 'events';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { PassThrough, Readable } from 'stream';
import { setTimeout as sleep } from 'timers/promises';

describe('CouchdbService', () => {
  let service: CouchdbService;
  let mockHttpService: HttpService;
  let responseInterceptor: (err: any) => any;

  const DATABASE_URL = 'some.url';
  const username = 'demo';
  const password = 'pass';

  beforeEach(async () => {
    mockHttpService = {
      post: () => of({}),
      get: () => of({}),
      put: () => of({}),
      delete: () => of({}),
      axiosRef: {
        defaults: {},
        interceptors: {
          response: {
            use: (onFulfilled: any, onRejected: any) =>
              (responseInterceptor = onRejected),
          },
        },
      },
    } as any;

    const config: Record<string, string> = {};
    config[CouchdbService.DATABASE_URL_ENV] = DATABASE_URL;
    config[CouchdbService.DATABASE_USER_ENV] = username;
    config[CouchdbService.DATABASE_PASSWORD_ENV] = password;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CouchdbService,
        { provide: HttpService, useValue: mockHttpService },
        { provide: ConfigService, useValue: new ConfigService(config) },
      ],
    }).compile();

    service = module.get<CouchdbService>(CouchdbService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should set the default auth header', () => {
    expect(mockHttpService.axiosRef.defaults.auth).toEqual({
      username: username,
      password: password,
    });
  });

  it('should transform axios errors to HttpExceptions with the same status code', async () => {
    const axiosError = {
      response: {
        data: {
          error: 'not_found',
          reason: 'missing',
        },
        status: 404,
      },
    };

    let result!: HttpException;
    try {
      await responseInterceptor(axiosError);
    } catch (err) {
      result = err as HttpException;
    }
    expect(result).toBeInstanceOf(HttpException);
    expect(result.getStatus()).toBe(404);
    expect(result.getResponse()).toBe(axiosError.response.data);
    expect(result.message).toBe('CouchDB responded 404 not_found');
  });

  it('should name the status in the message when CouchDB sends no error code', async () => {
    const axiosError = { response: { data: 'Internal error', status: 500 } };

    const result = await responseInterceptor(axiosError).catch(
      (err: HttpException) => err,
    );

    expect(result.getStatus()).toBe(500);
    expect(result.getResponse()).toBe('Internal error');
    expect(result.message).toBe('CouchDB responded 500');
  });

  it('should map a failed request that carries a success status to Bad Gateway', async () => {
    // a body cut short after CouchDB already answered 200 must not reach the
    // client as a 200, or a truncated response looks like a complete one
    const axiosError = {
      message: 'aborted',
      response: { data: '', status: 200 },
    };

    const result = await responseInterceptor(axiosError).catch(
      (err: HttpException) => err,
    );

    expect(result).toBeInstanceOf(HttpException);
    expect(result.getStatus()).toBe(HttpStatus.BAD_GATEWAY);
  });

  it.each(['connect ECONNREFUSED', 'socket hang up', 'timeout exceeded'])(
    'should map a request CouchDB did not answer (%s) to Bad Gateway',
    async (message) => {
      const axiosError = { message, request: {} };

      const result = await responseInterceptor(axiosError).catch(
        (err: HttpException) => err,
      );

      expect(result).toBeInstanceOf(HttpException);
      expect(result.getStatus()).toBe(HttpStatus.BAD_GATEWAY);
      expect(result.cause).toBe(axiosError);
    },
  );

  it('should pass on an error of a request that was never sent', async () => {
    const configError = new Error('Invalid URL');

    await expect(responseInterceptor(configError)).rejects.toBe(configError);
  });

  it('should name the CouchDB error in the message of a failed stream request', async () => {
    const body = Readable.from(['{"error":"not_found","reason":"missing"}']);
    (mockHttpService.axiosRef as any).request = jest
      .fn()
      .mockRejectedValue(new HttpException(body as any, 404));

    const error: HttpException = await service
      .getStream('db', '_all_docs')
      .catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(404);
    expect(error.getResponse()).toEqual({
      error: 'not_found',
      reason: 'missing',
    });
    expect(error.message).toBe('CouchDB responded 404 not_found');
  });

  it('should not buffer an oversized error body of a stream request', async () => {
    const hugeBody = Readable.from(
      (function* () {
        for (let i = 0; i < 512; i++) {
          yield 'x'.repeat(1024);
        }
      })(),
    );
    (mockHttpService.axiosRef as any).request = jest
      .fn()
      .mockRejectedValue(new HttpException(hugeBody as any, 500));

    const error: HttpException = await service
      .getStream('db', '_all_docs')
      .catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(500);
    expect(JSON.stringify(error.getResponse()).length).toBeLessThan(1024);
    expect(error.message).toBe('CouchDB responded 500');
    expect(hugeBody.destroyed).toBe(true);
  });

  it('should return the user after receiving success response', async () => {
    const credentials = { username: 'username', password: 'somePass' };
    jest.spyOn(mockHttpService, 'get').mockReturnValue(
      of({
        data: { userCtx: { name: credentials.username, roles: ['user_app'] } },
      } as any),
    );

    const response = await firstValueFrom(
      service.login(credentials.username, credentials.password),
    );

    expect(mockHttpService.get).toHaveBeenCalledWith(
      `${DATABASE_URL}/_session`,
      { auth: credentials },
    );
    expect(response).toEqual({ name: 'username', roles: ['user_app'] });
  });

  it.each([
    { couchdb: 401, expected: 401 },
    { couchdb: 403, expected: 401 }, // locked account
    { couchdb: 404, expected: 502 },
    { couchdb: 500, expected: 500 },
    { couchdb: 502, expected: 502 },
  ])(
    'should answer a login with $expected if CouchDB responds $couchdb',
    ({ couchdb, expected }) => {
      jest
        .spyOn(mockHttpService, 'get')
        .mockReturnValue(throwError(() => new HttpException('error', couchdb)));

      return expect(
        firstValueFrom(service.login('user', 'pw')),
      ).rejects.toMatchObject({ status: expected });
    },
  );

  describe('URL building', () => {
    it.each<[string | undefined, CouchdbPath | undefined, string]>([
      [undefined, undefined, '/'],
      ['app', undefined, '/app/'],
      ['app', '_all_docs', '/app/_all_docs'],
      ['app', 'Child:1', '/app/Child%3A1'],
      ['_users', 'org.couchdb.user:x', '/_users/org.couchdb.user%3Ax'],
      ['app', 'a/b', '/app/a%2Fb'],
      ['app', 'a b+c ü', '/app/a%20b%2Bc%20%C3%BC'],
      ['app', '..%2Fx', '/app/..%252Fx'],
      ['app', '_design/my view', '/app/_design/my%20view'],
      ['app', '_local/a/b', '/app/_local/a%2Fb'],
      ['app', ['_design/d', '_view', 'v'], '/app/_design/d/_view/v'],
      [
        'app-attachments',
        ['Child:1', 'photo.jpg'],
        '/app-attachments/Child%3A1/photo.jpg',
      ],
      [
        'app-attachments',
        ['Child:1', '../../app'],
        '/app-attachments/Child%3A1/..%2F..%2Fapp',
      ],
      [
        undefined,
        ['_node', '_local', '_config', 'jwt_keys'],
        '/_node/_local/_config/jwt_keys',
      ],
    ])('should encode db %p and path %p as %p', (db, path, expected) => {
      expect(buildCouchdbPath(db, path)).toBe(expected);
    });

    it.each<[string | undefined, CouchdbPath | undefined]>([
      ['', undefined],
      ['.', undefined],
      ['..', 'x'],
      ['app/x', undefined],
      ['../app', 'x'],
      ['app', ''],
      ['app', '.'],
      ['app', '..'],
      ['app', '_design/..'],
      ['app', '_local/'],
      ['app', ['..', 'x']],
      ['app', ['Child:1', '..']],
      ['app', ['Child:1', '.']],
      ['app', ['Child:1', '']],
      ['app', '\uD800'],
    ])('should reject db %p with path %p', (db, path) => {
      expect(() => buildCouchdbPath(db, path)).toThrow(BadRequestException);
    });

    it('should request the encoded URL', async () => {
      jest.spyOn(mockHttpService, 'delete');

      await firstValueFrom(service.delete('db', ['Child:1', 'a b']));

      expect(mockHttpService.delete).toHaveBeenCalledWith(
        `${DATABASE_URL}/db/Child%3A1/a%20b`,
        { params: undefined },
      );
    });

    it.each<[string, () => Promise<unknown>]>([
      ['get', () => firstValueFrom(service.get('db', '..'))],
      ['put', () => firstValueFrom(service.put('db', { _id: '' }))],
      ['delete', () => firstValueFrom(service.delete('db', ['doc', '..']))],
      ['getStream', () => service.getStream('db', ['..', '_view', 'v'])],
    ])(
      'should fail %s with an invalid path without sending a request',
      async (_, request) => {
        (mockHttpService.axiosRef as any).request = jest.fn();
        jest.spyOn(mockHttpService, 'get');
        jest.spyOn(mockHttpService, 'put');
        jest.spyOn(mockHttpService, 'delete');

        await expect(request()).rejects.toBeInstanceOf(BadRequestException);

        expect(mockHttpService.get).not.toHaveBeenCalled();
        expect(mockHttpService.put).not.toHaveBeenCalled();
        expect(mockHttpService.delete).not.toHaveBeenCalled();
        expect(mockHttpService.axiosRef.request).not.toHaveBeenCalled();
      },
    );
  });

  describe('putStream', () => {
    const TIMEOUT_MS = 200;
    const BODY = 'file content';
    let server: Server;
    let uploadService: CouchdbService;

    beforeEach(async () => {
      server = createServer().listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      uploadService = new CouchdbService(
        new HttpService(axios.create({ timeout: TIMEOUT_MS })),
        new ConfigService({
          [CouchdbService.DATABASE_URL_ENV]: `http://127.0.0.1:${port}`,
          [CouchdbService.DATABASE_USER_ENV]: username,
          [CouchdbService.DATABASE_PASSWORD_ENV]: password,
        }),
      );
    });

    afterEach(() => {
      server.closeAllConnections();
      server.close();
    });

    function createUpload() {
      return Object.assign(new PassThrough(), {
        headers: { 'content-length': `${BODY.length}` },
      });
    }

    function putFile(upload: Readable) {
      return firstValueFrom(
        uploadService.putStream(
          'app-attachments',
          ['Child:1', 'photo'],
          upload as IncomingMessage,
        ),
      );
    }

    it.each([
      ['while it is sent', false],
      ['before the request', true],
    ])(
      'should end the request if CouchDB does not answer after the body was read %s',
      async (_, consumedBefore) => {
        const connectionClosed = new Promise((resolve) =>
          server.once('connection', (socket) => socket.once('close', resolve)),
        );
        const upload = createUpload();
        upload.end(BODY);
        if (consumedBefore) {
          upload.resume();
          await once(upload, 'close');
        }

        const error: HttpException = await putFile(upload).catch((err) => err);

        expect(error).toBeInstanceOf(HttpException);
        expect(error.getStatus()).toBe(HttpStatus.BAD_GATEWAY);
        await connectionClosed;
      },
    );

    it('should not limit the time for sending the body', async () => {
      const answer = { ok: true, id: 'Child:1', rev: '1-a' };
      server.on('request', (req: IncomingMessage, res: ServerResponse) => {
        res.setHeader('content-type', 'application/json');
        req.resume().on('end', () => res.end(JSON.stringify(answer)));
      });
      const upload = createUpload();
      upload.write(BODY.slice(0, 4));

      const result = putFile(upload);
      await sleep(2 * TIMEOUT_MS);
      upload.end(BODY.slice(4));

      await expect(result).resolves.toEqual(answer);
    });
  });
});
