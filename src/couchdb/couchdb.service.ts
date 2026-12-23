import { HttpService } from '@nestjs/axios';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AxiosResponse, Method } from 'axios';
import { Agent as HttpAgent, IncomingMessage } from 'http';
import { Agent as HttpsAgent } from 'https';
import { pick } from 'lodash';
import { catchError, defer, map, Observable, of } from 'rxjs';
import { Readable } from 'stream';
import {
  DatabaseDocument,
  DocSuccess,
} from '../restricted-endpoints/replication/bulk-document/couchdb-dtos/bulk-docs.dto';
import {
  SessionResponse,
  UserInfo,
} from '../restricted-endpoints/session/user-auth.dto';

/**
 * A path below a database: a document id (or an endpoint like `_all_docs`),
 * or its segments, e.g. `[docId, attachmentName]`.
 * The first segment is a document id, the others are single path segments.
 */
export type CouchdbPath = string | [string, ...string[]];

/** document id prefixes that CouchDB expects as a literal `/` in the URL */
const DOC_ID_PREFIXES = ['_design/', '_local/'];

/**
 * Build the URL path (`/<db>/<path>`) of a CouchDB resource, encoding each
 * part so that it addresses exactly the given database and document.
 *
 * @throws BadRequestException for a database name containing `/` or any
 *   part that is empty, `.` or `..` (URL resolution would drop or merge it)
 */
export function buildCouchdbPath(db?: string, path?: CouchdbPath): string {
  let url = '/';
  if (db !== undefined) {
    if (db.includes('/')) {
      throw invalidPathPart('illegal_database_name');
    }
    url += encodePathSegment(db, 'illegal_database_name') + '/';
  }
  if (path !== undefined) {
    const [docId, ...segments] = typeof path === 'string' ? [path] : path;
    url += [
      encodeDocId(docId),
      ...segments.map((s) => encodePathSegment(s, 'illegal_docid')),
    ].join('/');
  }
  return url;
}

function encodeDocId(docId: string): string {
  const prefix = DOC_ID_PREFIXES.find((p) => docId.startsWith(p)) ?? '';
  return (
    prefix + encodePathSegment(docId.slice(prefix.length), 'illegal_docid')
  );
}

function encodePathSegment(segment: string, error: string): string {
  if (segment === '' || segment === '.' || segment === '..') {
    throw invalidPathPart(error);
  }
  try {
    return encodeURIComponent(segment);
  } catch {
    // lone surrogates cannot be encoded
    throw invalidPathPart(error);
  }
}

function invalidPathPart(error: string) {
  return new BadRequestException({
    error,
    reason: 'Invalid database name or document id',
  });
}

/** headers of an upload that describe its body or the revision to replace */
const UPLOAD_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'if-match',
];

/** lowest HTTP status that does not indicate success */
const FIRST_NON_SUCCESS_STATUS = 300;

/** the parts of a rejected axios request this service maps to an exception */
interface AxiosErrorLike {
  message?: string;
  /** set once the request was sent, also if no response arrived */
  request?: unknown;
  response?: { status: number; data: unknown };
}

@Injectable()
export class CouchdbService {
  static readonly DATABASE_USER_ENV = 'DATABASE_USER';
  static readonly DATABASE_PASSWORD_ENV = 'DATABASE_PASSWORD';
  static readonly DATABASE_URL_ENV = 'DATABASE_URL';

  /** upper bounds for buffering the body of a failed stream request */
  private static readonly MAX_ERROR_BODY_BYTES = 64 * 1024;
  private static readonly ERROR_BODY_TIMEOUT_MS = 5_000;

  /**
   * Uploads can take minutes on a slow connection of the client, so they do not
   * use the limited connections shared by all other requests.
   */
  private readonly uploadAgents = {
    httpAgent: new HttpAgent(),
    httpsAgent: new HttpsAgent(),
  };

  /**
   * The URL to the CouchDB instance
   */
  readonly databaseUrl: string;

  constructor(
    private httpService: HttpService,
    private configService: ConfigService,
  ) {
    this.databaseUrl = this.requireEnv(CouchdbService.DATABASE_URL_ENV);

    this.initAddBasicAuthHeaderByDefault();
    this.initMapAxiosErrorsToNestjsExceptions();
  }

  private requireEnv(key: string): string {
    const value = this.configService.get<string>(key);
    if (!value) {
      throw new Error(`Required environment variable ${key} is not set`);
    }
    return value;
  }

  private initAddBasicAuthHeaderByDefault() {
    this.httpService.axiosRef.defaults.auth = {
      username: this.requireEnv(CouchdbService.DATABASE_USER_ENV),
      password: this.requireEnv(CouchdbService.DATABASE_PASSWORD_ENV),
    };
  }

  private initMapAxiosErrorsToNestjsExceptions() {
    this.httpService.axiosRef.interceptors.response.use(undefined, (err) =>
      Promise.reject(this.toNestException(err)),
    );
  }

  /**
   * Map an axios error to the exception the client should receive.
   *
   * A request that failed even though CouchDB had answered with a success
   * status (a body cut short, for example) must not keep that status: the
   * incomplete response would reach the client looking like a complete one.
   *
   * A request that CouchDB did not answer at all (refused, reset, timed out)
   * is a gateway failure as well, not an internal error of this service.
   */
  private toNestException(err: AxiosErrorLike): Error {
    const response = err.response;
    if (!response) {
      if (!err.request) {
        // the request was never sent, e.g. an invalid request config
        return err as Error;
      }
      return new HttpException(
        { error: 'bad_gateway', reason: 'no response from the database' },
        HttpStatus.BAD_GATEWAY,
        { cause: err },
      );
    }
    if (response.status < FIRST_NON_SUCCESS_STATUS) {
      return new HttpException(
        { error: 'bad_gateway', reason: err.message ?? 'incomplete response' },
        HttpStatus.BAD_GATEWAY,
      );
    }
    return new HttpException(
      response.data as string | Record<string, unknown>,
      response.status,
    );
  }

  head(
    databaseName?: string,
    documentId?: CouchdbPath,
    params?: Record<string, unknown>,
  ): Observable<AxiosResponse> {
    return defer(() =>
      this.httpService.head(this.buildDocUrl(databaseName, documentId), {
        params,
      }),
    );
  }

  get<T = DatabaseDocument>(
    databaseName?: string,
    documentId?: CouchdbPath,
    params?: Record<string, unknown>,
  ): Observable<T> {
    return defer(() =>
      this.httpService.get<T>(this.buildDocUrl(databaseName, documentId), {
        params,
      }),
    ).pipe(map((response) => response.data));
  }

  /** @throws BadRequestException see {@link buildCouchdbPath} */
  private buildDocUrl(db?: string, documentId?: CouchdbPath): string {
    return this.databaseUrl + buildCouchdbPath(db, documentId);
  }

  /**
   * Create a database. Resolves successfully if it already exists (412).
   * Uses the proxy's admin credentials (applied to all requests by default).
   */
  createDb(dbName: string): Observable<{ ok: boolean }> {
    return defer(() =>
      this.httpService.put<{ ok: boolean }>(this.buildDocUrl(dbName)),
    ).pipe(
      map((response) => response.data),
      catchError((err) => {
        const status = err?.status ?? err?.getStatus?.();
        if (status === 412) {
          // database already exists
          return of({ ok: true });
        }
        throw err;
      }),
    );
  }

  /**
   * GET a CouchDB endpoint as a raw response stream (see {@link postStream}).
   */
  async getStream(
    databaseName?: string,
    documentId?: CouchdbPath,
    params?: Record<string, unknown>,
  ): Promise<Readable> {
    return this.requestStream(
      'get',
      this.buildDocUrl(databaseName, documentId),
      undefined,
      params,
    );
  }

  /**
   * POST to a CouchDB endpoint and return the raw response body stream
   * instead of a buffered, parsed object.
   *
   * Used for large responses (_all_docs, _bulk_get, _find) that are
   * filtered and forwarded incrementally instead of being held in memory.
   *
   * Rejects with the same HttpException mapping as the buffered methods if
   * CouchDB responds with an error status.
   */
  async postStream(
    dbName: string,
    documentID: CouchdbPath,
    body: unknown,
    params?: Record<string, unknown>,
  ): Promise<Readable> {
    return this.requestStream(
      'post',
      this.buildDocUrl(dbName, documentID),
      body,
      params,
    );
  }

  private async requestStream(
    method: Method,
    url: string,
    data: unknown,
    params?: Record<string, unknown>,
  ): Promise<Readable> {
    try {
      const response = await this.httpService.axiosRef.request<Readable>({
        method,
        url,
        data,
        params,
        responseType: 'stream',
        // axios does not decompress stream responses — request an
        // uncompressed body on this internal hop; client-facing compression
        // is applied separately by the compression middleware
        headers: { 'Accept-Encoding': 'identity' },
      });
      return response.data;
    } catch (error) {
      throw await this.toBufferedError(error);
    }
  }

  /**
   * The axios error interceptor wraps error responses in HttpExceptions,
   * but for stream requests the wrapped body is itself a stream. Read it
   * so callers get the same parsed-JSON HttpException as buffered methods.
   */
  private async toBufferedError(error: unknown): Promise<unknown> {
    if (!(error instanceof HttpException)) {
      return error;
    }
    const body = error.getResponse();
    if (!(body instanceof Readable)) {
      return error;
    }
    const text = await this.readBoundedText(body);
    if (text === undefined) {
      return new HttpException(
        { error: 'unreadable_error_body' },
        error.getStatus(),
      );
    }
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text if the error body is not JSON
    }
    return new HttpException(
      parsed as string | Record<string, unknown>,
      error.getStatus(),
    );
  }

  /**
   * Read a CouchDB error body as text, giving up once it exceeds
   * {@link MAX_ERROR_BODY_BYTES} or stalls for {@link ERROR_BODY_TIMEOUT_MS},
   * so an oversized or hanging body cannot grow memory or block the request.
   *
   * @returns the body text, or undefined if it could not be read within those bounds
   */
  private async readBoundedText(body: Readable): Promise<string | undefined> {
    const chunks: Buffer[] = [];
    let size = 0;
    const timeout = setTimeout(
      () => body.destroy(),
      CouchdbService.ERROR_BODY_TIMEOUT_MS,
    ).unref();
    try {
      for await (const chunk of body) {
        size += chunk.length;
        if (size > CouchdbService.MAX_ERROR_BODY_BYTES) {
          return undefined;
        }
        chunks.push(Buffer.from(chunk));
      }
    } catch {
      return undefined;
    } finally {
      clearTimeout(timeout);
      body.destroy();
    }
    return Buffer.concat(chunks).toString();
  }

  put(dbName: string, document: DatabaseDocument): Observable<DocSuccess> {
    return defer(() =>
      this.httpService.put<DocSuccess>(
        this.buildDocUrl(dbName, document._id ?? ''),
        document,
      ),
    ).pipe(map((response) => response.data));
  }

  /**
   * Stream the body of a client's request to CouchDB, e.g. an attachment.
   *
   * Once the body was received completely, the request to CouchDB is finished
   * even if the client disconnects, so the result is always known.
   */
  putStream(
    dbName: string,
    documentID: CouchdbPath,
    upload: IncomingMessage,
    params?: Record<string, unknown>,
  ): Observable<DocSuccess> {
    return defer(() =>
      this.httpService.put<DocSuccess>(
        this.buildDocUrl(dbName, documentID),
        upload,
        {
          params,
          headers: {
            'content-type': 'application/octet-stream',
            ...pick(upload.headers, UPLOAD_HEADERS),
          },
          ...this.uploadAgents,
          timeout: 0,
          // following redirects would hold the whole body in memory
          maxRedirects: 0,
        },
      ),
    ).pipe(map((response) => response.data));
  }

  post<T>(
    dbName: string,
    documentID: CouchdbPath,
    body: unknown,
    params?: Record<string, unknown>,
  ): Observable<T> {
    return defer(() =>
      this.httpService.post<T>(this.buildDocUrl(dbName, documentID), body, {
        params,
      }),
    ).pipe(map((res) => res.data));
  }

  delete(
    db: string,
    id: CouchdbPath,
    params?: Record<string, unknown>,
  ): Observable<DocSuccess> {
    return defer(() =>
      this.httpService.delete<DocSuccess>(this.buildDocUrl(db, id), { params }),
    ).pipe(map((res) => res.data));
  }

  login(username: string, password: string): Observable<UserInfo> {
    return this.httpService
      .get<SessionResponse>(`${this.databaseUrl}/_session`, {
        auth: {
          username: username,
          password: password,
        },
      })
      .pipe(
        map((res) => res.data.userCtx),
        catchError(() => {
          throw new UnauthorizedException();
        }),
      );
  }
}
