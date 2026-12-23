import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Logger,
  Param,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { firstValueFrom } from 'rxjs';
import { CombinedAuthGuard } from '../../auth/guards/combined-auth/combined-auth.guard';
import { OnlyAuthenticated } from '../../auth/only-authenticated.decorator';
import { User } from '../../auth/user.decorator';
import { ClientDisconnectedError } from '../../common/client-disconnected.error';
import { JsonArrayResponseStream } from '../../common/json-array-response-stream';
import { streamFilteredJsonArray } from '../../common/stream-filtered-json-array';
import { CouchdbPath, CouchdbService } from '../../couchdb/couchdb.service';
import { PermissionService } from '../../permissions/permission/permission.service';
import {
  INTERNAL_LIMIT_MULTIPLIER,
  MAX_INTERNAL_LIMIT,
  MIN_INTERNAL_LIMIT,
} from '../replication/changes/changes.controller';
import {
  DatabaseDocument,
  DocSuccess,
} from '../replication/bulk-document/couchdb-dtos/bulk-docs.dto';
import { UserInfo } from '../session/user-auth.dto';
import {
  ViewQueryParams,
  ViewResponse,
  ViewResponseRow,
} from './couchdb-dtos/view.dto';

/**
 * Streams a paginated `_view` response to the client as JSON: permitted rows
 * are sent as soon as each internal CouchDB batch is filtered, instead of
 * accumulating everything in memory first.
 *
 * Field order differs from a plain CouchDB view response (`rows` before
 * `total_rows`/`offset` instead of after) because `offset` can only be
 * computed once every row has been examined; JSON object key order carries
 * no meaning for a client doing normal property access.
 */
class ViewResponseStream extends JsonArrayResponseStream {
  constructor(res: Response) {
    super(res, '{"rows":[');
  }

  /** Write one batch of permitted rows, opening the envelope if needed. */
  async writeRows(rows: ViewResponseRow[]): Promise<void> {
    await this.writeItems(rows, (row) => row);
  }

  /** Append `total_rows`/`offset` and end the response. */
  async finish(totalRows: number, offset: number): Promise<void> {
    await this.closeWith(`],"total_rows":${totalRows},"offset":${offset}}`);
  }
}

/**
 * Handle design document and view query endpoints that contain slashes
 * in their path (e.g. `_design/viewname` or `_design/viewname/_view/by_field`).
 *
 * These cannot be handled by the generic `/:db/:docId` route in {@link DocumentController}
 * because NestJS route parameters do not capture path segments containing slashes.
 */
@UseGuards(CombinedAuthGuard)
@Controller()
export class DesignDocumentController {
  private readonly logger = new Logger(DesignDocumentController.name);

  constructor(
    private readonly couchdbService: CouchdbService,
    private readonly permissionService: PermissionService,
  ) {}

  /**
   * Fetch a design document from CouchDB.
   * @param db database name
   * @param designName design document name (without `_design/` prefix)
   * @param user logged in user
   * @param queryParams additional CouchDB query params
   */
  @OnlyAuthenticated()
  @Get(':db/_design/:designName')
  getDesignDoc(
    @Param('db') db: string,
    @Param('designName') designName: string,
    @User() user: UserInfo,
    @Query() queryParams?: Record<string, string>,
  ) {
    return this.couchdbService.get(db, `_design/${designName}`, queryParams);
  }

  /**
   * Create or update a design document in CouchDB.
   * The permission for this is checked by {@link PermissionService.checkerFor}.
   * @param db database name
   * @param designName design document name (without `_design/` prefix)
   * @param document the design document body
   * @param user logged in user
   */
  @OnlyAuthenticated()
  @Put(':db/_design/:designName')
  async putDesignDoc(
    @Param('db') db: string,
    @Param('designName') designName: string,
    @Body() document: DatabaseDocument,
    @User() user: UserInfo,
  ): Promise<DocSuccess> {
    document._id = `_design/${designName}`;
    const action = document._deleted
      ? 'delete'
      : document._rev
        ? 'update'
        : 'create';
    if (
      !(await this.permissionService.isAllowedTo(action, document, user, db))
    ) {
      throw new ForbiddenException(
        'Missing permission to manage design documents',
      );
    }

    return firstValueFrom(this.couchdbService.put(db, document));
  }

  /**
   * Query a CouchDB view and filter the results based on user permissions.
   *
   * Proxies the request to CouchDB and streams back the rows of documents that
   * the user is permitted to read. For this check the documents are always
   * requested from CouchDB, and left out of the response unless the client asked
   * for them. Reduced results belong to no single document, so they are only
   * available to users who may read everything in the database.
   *
   * When a valid `limit` is given, the backend might request more rows than
   * `limit` in order to find `limit` permitted ones.
   * To query further pages the frontend should then use the returned `offset`,
   * set `skip = offset + limit` and omit `startkey` in order to fetch the next
   * page of docs.
   *
   * @param db database name
   * @param designName design document name (without `_design/` prefix)
   * @param viewName the view to query
   * @param user logged in user
   * @param queryParams CouchDB view query parameters (key, startkey, endkey, include_docs, limit, skip, etc.)
   * @param res
   */
  @OnlyAuthenticated()
  @Get(':db/_design/:designName/_view/:viewName')
  async queryView(
    @Param('db') db: string,
    @Param('designName') designName: string,
    @Param('viewName') viewName: string,
    @User() user: UserInfo,
    @Query() queryParams: ViewQueryParams,
    @Res() res: Response,
  ): Promise<void> {
    const viewPath: CouchdbPath = [`_design/${designName}`, '_view', viewName];
    if (this.permissionService.canReadAll(user, db)) {
      const source = await this.couchdbService.getStream(
        db,
        viewPath,
        queryParams,
      );
      await streamFilteredJsonArray(source, 'rows', (row) => row, res);
      return;
    }

    const includeDocs = isTrue(queryParams.include_docs);
    const params: ViewQueryParams = { ...queryParams, include_docs: 'true' };
    if (!includeDocs) {
      // do not load files for docs that are left out of the response
      delete params.attachments;
    }
    const permittedRows = (rows: ViewResponseRow[]) =>
      this.permittedRows(user, db, rows, includeDocs);
    const limit = this.parseInt(queryParams.limit, 1);

    if (limit === undefined) {
      const source = await this.couchdbService
        .getStream(db, viewPath, params)
        .catch(refuseReducedResult);
      await streamFilteredJsonArray(
        source,
        'rows',
        {
          batchSize: PermissionService.ENTITY_LOOKUP_BATCH_SIZE,
          mapBatch: permittedRows,
        },
        res,
      );
      return;
    }

    const skip = this.parseInt(queryParams.skip) ?? 0;
    const stream = new ViewResponseStream(res);
    try {
      const { total_rows, offset } = await this.streamPermittedViewRows(
        db,
        viewPath,
        params,
        skip,
        limit,
        permittedRows,
        stream,
      );
      await stream.finish(total_rows, offset);
    } catch (error) {
      // before the `headersSent` guard on purpose, see
      // {@link ChangesController.abortStreamOrRethrow}
      if (error instanceof ClientDisconnectedError) {
        this.logger.debug(
          'aborting streamed _view response: client disconnected',
        );
        res.destroy();
        return;
      }
      if (!res.headersSent) throw error;
      this.logger.warn('aborting streamed _view response after error', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.destroy();
    }
  }

  /**
   * Iteratively fetch from the view with an inflated internal `limit`,
   * filter by permission, and stream each permitted batch to the client.
   *
   * `offset` is defined so that pagination keeps working exactly like direct
   * CouchDB access once the client drops `startkey` and pages by absolute
   * position: it starts out as CouchDB's own `offset` for `skip` (identical
   * to talking to CouchDB directly when nothing gets filtered), and grows by
   * exactly the number of denied rows that had to be skipped over, so that
   * `offset + rows.length` always lands on the first not-yet-seen row.
   */
  private async streamPermittedViewRows(
    db: string,
    viewPath: CouchdbPath,
    queryParams: ViewQueryParams,
    skip: number,
    limit: number,
    permittedRows: (
      rows: ViewResponseRow[],
    ) => Promise<(ViewResponseRow | undefined)[]>,
    stream: ViewResponseStream,
  ): Promise<{ total_rows: number; offset: number }> {
    const baseParams: ViewQueryParams = { ...queryParams };
    delete baseParams.skip;
    delete baseParams.limit;

    let rawExamined = 0;
    let permittedCollected = 0;
    let total_rows = 0;
    let firstBatchOffset = skip;
    let firstBatch = true;

    while (permittedCollected < limit && !stream.isClosed) {
      const remaining = limit - permittedCollected;
      const internalLimit = Math.min(
        Math.max(remaining * INTERNAL_LIMIT_MULTIPLIER, MIN_INTERNAL_LIMIT),
        MAX_INTERNAL_LIMIT,
      );

      const response = await firstValueFrom(
        this.couchdbService.get<ViewResponse>(db, viewPath, {
          ...baseParams,
          skip: skip + rawExamined,
          limit: internalLimit,
        }),
      ).catch(refuseReducedResult);

      if (firstBatch) {
        total_rows = response.total_rows ?? 0;
        firstBatchOffset = response.offset ?? skip;
        firstBatch = false;
      }

      // one entry per examined row, `undefined` for a denied one
      const rows = await permittedRows(response.rows);
      let permittedInBatch = 0;
      let cutoffIndex = -1;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i]) {
          permittedInBatch++;
          if (permittedCollected + permittedInBatch === limit) {
            cutoffIndex = i;
            break;
          }
        }
      }

      if (cutoffIndex >= 0) {
        // Enough permitted rows were found partway through this batch: stop
        // exactly here so `rawExamined` reflects only what was needed.
        await stream.writeRows(
          rows.slice(0, cutoffIndex + 1).filter((row) => row !== undefined),
        );
        rawExamined += cutoffIndex + 1;
        permittedCollected = limit;
        break;
      }

      await stream.writeRows(rows.filter((row) => row !== undefined));
      rawExamined += rows.length;
      permittedCollected += permittedInBatch;

      if (rows.length < internalLimit) break; // view exhausted
    }

    return {
      total_rows,
      offset: firstBatchOffset + rawExamined - permittedCollected,
    };
  }

  /**
   * Map each row to what the user may see of it, or `undefined` if nothing.
   *
   * Both the document a row belongs to and the document returned with it (which
   * can be another one, see {@link returnsOwnDoc}) must be readable.
   */
  private async permittedRows(
    user: UserInfo,
    db: string,
    rows: ViewResponseRow[],
    includeDocs: boolean,
  ): Promise<(ViewResponseRow | undefined)[]> {
    const fetchedDocs = await this.permissionService.fetchExistingDocs(
      db,
      rows
        .filter((row) => row.id && !returnsOwnDoc(row))
        .map((row) => ({ _id: row.id })),
    );
    const ownDocOf = (row: ViewResponseRow) =>
      returnsOwnDoc(row) ? row.doc : fetchedDocs.get(row.id);

    const can = await this.permissionService.checkerFor(
      user,
      db,
      rows.flatMap((row) => [ownDocOf(row), row.doc].filter((doc) => !!doc)),
    );
    const canRead = (doc?: DatabaseDocument | null) =>
      !!doc && can('read', doc);

    return rows.map((row) => {
      if (!canRead(ownDocOf(row))) {
        return undefined;
      }
      if (!includeDocs) {
        return { ...row, doc: undefined };
      }
      return canRead(row.doc) ? row : undefined;
    });
  }

  private parseInt(value: unknown, min = 0): number | undefined {
    if (typeof value !== 'string') return undefined;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= min ? parsed : undefined;
  }
}

/** Read a boolean query parameter like CouchDB: in any casing, the last one counts. */
function isTrue(param: unknown): boolean {
  return String([param].flat().at(-1)).toLowerCase() === 'true';
}

/**
 * Whether `row.doc` is the current version of the document the row belongs to.
 * With an `_id` or `_rev` in the row's value, CouchDB returns that document or
 * revision instead.
 */
function returnsOwnDoc(row: ViewResponseRow): boolean {
  return !!row.doc && row.doc._id === row.id && !row.value?._rev;
}

/**
 * CouchDB rejects `include_docs` for a result that would be reduced, which also
 * covers views that are reduced by default. Tell the client the actual reason.
 */
function refuseReducedResult(error: unknown): never {
  if (
    error instanceof HttpException &&
    error.getStatus() === 400 &&
    JSON.stringify(error.getResponse()).includes('invalid for reduce')
  ) {
    throw new ForbiddenException(
      'Reduced view results need permission to read all documents, use reduce=false to query single rows',
    );
  }
  throw error;
}
