import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { Response } from 'express';
import { Readable } from 'stream';
import { firstValueFrom, from, Observable } from 'rxjs';
import { JsonArrayResponseStream } from '../../../common/json-array-response-stream';
import { CombinedAuthGuard } from '../../../auth/guards/combined-auth/combined-auth.guard';
import { User } from '../../../auth/user.decorator';
import { ClientDisconnectedError } from '../../../common/client-disconnected.error';
import { streamFilteredJsonArray } from '../../../common/stream-filtered-json-array';
import { CouchdbService } from '../../../couchdb/couchdb.service';
import { UserInfo } from '../../session/user-auth.dto';
import { BulkDocumentService } from './bulk-document.service';
import { AllDocsRequest } from './couchdb-dtos/all-docs.dto';
import {
  BulkDocsRequest,
  BulkDocsResponse,
  DatabaseDocument,
  FindResponse,
} from './couchdb-dtos/bulk-docs.dto';
import { BulkGetRequest } from './couchdb-dtos/bulk-get.dto';
import { fieldsProjection } from './find-fields';
import { OnlyAuthenticated } from '../../../auth/only-authenticated.decorator';
import {
  INTERNAL_LIMIT_MULTIPLIER,
  MAX_INTERNAL_LIMIT,
} from '../changes/changes.controller';

/**
 * Streams a `_find` response to the client as JSON: permitted docs are sent as
 * soon as each internal CouchDB batch is filtered, instead of accumulating
 * everything in memory first.
 *
 * The envelope is opened lazily — after the first CouchDB batch succeeds — so
 * that upstream errors (e.g. unknown database) still yield a proper HTTP error
 * status rather than a truncated stream.
 */
class FindResponseStream extends JsonArrayResponseStream {
  constructor(
    res: Response,
    private readonly project: (doc: DatabaseDocument) => DatabaseDocument,
  ) {
    super(res, '{"docs":[');
  }

  /** Write one batch of permitted docs, opening the envelope if needed. */
  async writeDocs(docs: DatabaseDocument[]): Promise<void> {
    await this.writeItems(docs, this.project);
  }

  /** Append the bookmark and end the response. */
  async finish(bookmark: string): Promise<void> {
    await this.closeWith(`],"bookmark":${JSON.stringify(bookmark)}}`);
  }
}

/**
 * Handle endpoints for the CouchDB replication process and bulk actions
 * which are required by PouchDB.
 *
 * Enforces permissions of the current user, filtering requests and responses
 * between the connected CouchDB server and the client.
 *
 * Large read responses (_all_docs, _bulk_get, _find) are *streamed*:
 * the CouchDB response is parsed and permission-filtered incrementally and
 * forwarded to the client without buffering the whole payload (#109).
 */
@UseGuards(CombinedAuthGuard)
@Controller()
export class BulkDocEndpointsController {
  private readonly logger = new Logger(BulkDocEndpointsController.name);

  constructor(
    private readonly couchdbService: CouchdbService,
    private readonly bulkDocumentService: BulkDocumentService,
  ) {}

  /**
   * Upload multiple documents with a single request.
   * See {@link https://docs.couchdb.org/en/stable/replication/protocol.html#upload-batch-of-changed-documents}
   *
   * @param db name of the database to which the documents should be uploaded
   * @param body list of documents to be saved in the remote database
   * @param user logged in user
   * @returns BulkDocsResponse list of success or error messages regarding the to-be-saved documents,
   *   with a `forbidden` error for each document the user may not write
   */
  @Post('/:db/_bulk_docs')
  @ApiOperation({
    description: `Upload multiple documents with a single request.\n\ncaveats: only works with ?include_docs=true`,
  })
  bulkDocs(
    @Param('db') db: string,
    @Body() body: BulkDocsRequest,
    @User() user: UserInfo,
  ): Observable<BulkDocsResponse> {
    return from(this.bulkDocumentService.handleBulkDocs(body, user, db));
  }

  /**
   * Find documents using a declarative JSON querying syntax.
   * The response is permission-filtered and streamed.
   * See {@link https://docs.couchdb.org/en/stable/api/database/find.html#post--db-_find}
   * If `body.limit` is undefined, 25 is used (same as CouchDB).
   * `body.skip` is discarded, only `body.bookmark` is supported.
   * `body.fields` is applied here, after checking the permissions on the full docs.
   *
   * @param db name of the database to query
   * @param body search query object
   * @param user logged in user
   * @param res
   */
  @Post('/:db/_find')
  @ApiOperation({
    description: `Find documents using a declarative JSON querying syntax.`,
  })
  async find(
    @Param('db') db: string,
    @Body()
    body:
      | {
          limit?: number;
          skip?: number;
          bookmark?: string;
          fields?: unknown;
          [key: string]: unknown;
        }
      | undefined,
    @User() user: UserInfo,
    @Res() res: Response,
  ): Promise<void> {
    if (!body) {
      throw new BadRequestException({
        error: 'bad_request',
        reason: 'Request body must be a JSON object',
      });
    }

    const permittedDocs = (docs: DatabaseDocument[]) =>
      this.bulkDocumentService.permittedFindDocs(user, db, docs);
    body.limit = body.limit ?? 25;
    delete body.skip;
    const project = fieldsProjection(body.fields);
    delete body.fields;

    const stream = new FindResponseStream(res, project);
    try {
      const bookmark = await this.streamPermittedFindDocs(
        db,
        body,
        body.limit,
        permittedDocs,
        stream,
      );
      await stream.finish(bookmark);
    } catch (error) {
      // before the `headersSent` guard on purpose, see
      // {@link ChangesController.abortStreamOrRethrow}
      if (error instanceof ClientDisconnectedError) {
        this.logger.debug(
          'aborting streamed _find response: client disconnected',
        );
        res.destroy();
        return;
      }
      if (!res.headersSent) throw error;
      this.logger.warn('aborting streamed _find response after error', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.destroy();
    }
  }

  /**
   * Iteratively fetch from `_find` with an inflated limit, filter by permission,
   * and stream each permitted batch to the client. Uses the CouchDB `bookmark`
   * to continue between rounds. Returns the bookmark that the client should use
   * for the next page.
   */
  private async streamPermittedFindDocs(
    db: string,
    body: { bookmark?: string; [key: string]: unknown },
    requestedLimit: number,
    permittedDocs: (docs: DatabaseDocument[]) => Promise<DatabaseDocument[]>,
    stream: FindResponseStream,
  ): Promise<string> {
    let bookmark = body.bookmark;

    while (stream.docsWritten < requestedLimit && !stream.isClosed) {
      const remaining = requestedLimit - stream.docsWritten;
      const internalLimit = Math.min(
        remaining * INTERNAL_LIMIT_MULTIPLIER,
        MAX_INTERNAL_LIMIT,
      );

      const batchStartBookmark = bookmark;
      const response = await firstValueFrom(
        this.couchdbService.post<FindResponse>(db, '_find', {
          ...body,
          limit: internalLimit,
          bookmark,
        }),
      );

      const allPermitted = await permittedDocs(response.docs);

      if (allPermitted.length > remaining) {
        // The batch has more permitted docs than needed. Re-fetch with a limit
        // sized to include exactly the docs we will return, so the resulting
        // bookmark points to just after the last written doc rather than past
        // the dropped permitted docs.
        const lastNeededRawIndex = response.docs.indexOf(
          allPermitted[remaining - 1],
        );
        const exact = await firstValueFrom(
          this.couchdbService.post<FindResponse>(db, '_find', {
            ...body,
            limit: lastNeededRawIndex + 1,
            bookmark: batchStartBookmark,
          }),
        );
        await stream.writeDocs(
          (await permittedDocs(exact.docs)).slice(0, remaining),
        );
        bookmark = exact.bookmark;
        break;
      }

      await stream.writeDocs(allPermitted);
      bookmark = response.bookmark;

      if (response.docs.length < internalLimit) break;
      if (!response.bookmark) break;
    }

    return bookmark ?? '';
  }

  /**
   * Create an index to speed up queries using the '_find' endpoint.
   * Indices are especially necessary when using sort inside a find-query.
   * The request is directly forwarded to the CouchDB instance {@link https://docs.couchdb.org/en/stable/api/database/find.html#post--db-_index}.
   * The user needs to be authenticated but no further permissions are enforced.
   *
   * @param db name of the database for which the index should be created
   * @param body index definition, see CouchDB docs for more details
   */
  @Post('/:db/_index')
  @OnlyAuthenticated()
  @ApiOperation({ description: `Create new index for the '_find' endpoint` })
  create_index(@Param('db') db: string, @Body() body: object) {
    return from(this.couchdbService.post(db, '_index', body));
  }

  /**
   * Retrieve multiple documents from database.
   * The response is permission-filtered and streamed.
   * See {@link https://docs.couchdb.org/en/stable/api/database/bulk-api.html?highlight=bulk_get#post--db-_bulk_get}
   *
   * @param db name of the database from which the documents are fetched
   * @param queryParams
   * @param body list of document IDs which should be fetched from the remote database
   * @param user logged in user
   * @param res
   */
  @Post('/:db/_bulk_get')
  async bulkGetPost(
    @Param('db') db: string,
    @Query() queryParams: Record<string, string>,
    @Body() body: BulkGetRequest,
    @User() user: UserInfo,
    @Res() res: Response,
  ): Promise<void> {
    const source = await this.couchdbService.postStream(
      db,
      '_bulk_get',
      body,
      queryParams,
    );
    await streamFilteredJsonArray(
      source,
      'results',
      this.bulkDocumentService.bulkGetResultMapper(user, db),
      res,
    );
  }

  /**
   * Fetch a bulk of documents specified by the ID's in the body.
   * The response is permission-filtered and streamed.
   * See {@link https://docs.couchdb.org/en/stable/api/database/bulk-api.html?highlight=all_docs#post--db-_all_docs}
   *
   * @param db name of the database from which the documents are fetched
   * @param queryParams
   * @param user logged in user
   * @param body a object containing document ID's to be fetched
   * @param res
   */
  @Post('/:db/_all_docs')
  async allDocs(
    @Param('db') db: string,
    @Query() queryParams: Record<string, string>,
    @User() user: UserInfo,
    @Body() body: AllDocsRequest,
    @Res() res: Response,
  ): Promise<void> {
    const source = await this.couchdbService.postStream(
      db,
      '_all_docs',
      body,
      queryParams,
    );
    await this.streamAllDocs(source, user, db, res);
  }

  @Get('/:db/_all_docs')
  async allDocsGet(
    @Param('db') db: string,
    @Query() queryParams: Record<string, string>,
    @User() user: UserInfo,
    @Res() res: Response,
  ): Promise<void> {
    const source = await this.couchdbService.getStream(
      db,
      '_all_docs',
      queryParams,
    );
    await this.streamAllDocs(source, user, db, res);
  }

  private async streamAllDocs(
    source: Readable,
    user: UserInfo,
    db: string,
    res: Response,
  ) {
    await streamFilteredJsonArray(
      source,
      'rows',
      this.bulkDocumentService.allDocsRowMapper(user, db),
      res,
    );
  }
}
