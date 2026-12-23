import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { BulkGetResult, ErrorDoc, OkDoc } from './couchdb-dtos/bulk-get.dto';
import {
  AllDocsRequest,
  AllDocsResponse,
  DocMetaInf,
} from './couchdb-dtos/all-docs.dto';
import {
  BulkDocsRequest,
  BulkDocsResponse,
  DatabaseDocument,
  DocError,
} from './couchdb-dtos/bulk-docs.dto';
import { UserInfo } from '../../session/user-auth.dto';
import {
  PermissionCheck,
  PermissionService,
} from '../../../permissions/permission/permission.service';
import { firstValueFrom } from 'rxjs';
import { ArrayItemMapper } from '../../../common/json-array-filter';
import {
  assertPlainDbName,
  CouchdbService,
} from '../../../couchdb/couchdb.service';
import { isCleanTombstone } from '../document-filter/clean-tombstone';
import { DocumentFilterService } from '../document-filter/document-filter.service';
import { AuditService } from '../../../audit/audit.service';
import {
  AttachmentCleanupService,
  isAttachmentsDb,
} from '../../../couchdb/attachment-cleanup.service';

/**
 * Handle bulk document requests with the remote CouchDB server
 * enforcing the permissions of the given user.
 */
@Injectable()
export class BulkDocumentService {
  private readonly logger = new Logger(BulkDocumentService.name);

  constructor(
    private readonly permissionService: PermissionService,
    private readonly couchdbService: CouchdbService,
    private readonly documentFilter: DocumentFilterService,
    private readonly auditService: AuditService,
    private readonly attachmentCleanupService: AttachmentCleanupService,
  ) {}

  /**
   * Per-item filter for single results of a `_bulk_get` response.
   * Maps each result to the result with non-permitted docs removed,
   * or `undefined` if the whole result should be dropped.
   *
   * Used by the streaming `_bulk_get` endpoint.
   */
  bulkGetResultMapper(user: UserInfo, db: string): ArrayItemMapper {
    return this.permissionService.streamMapper(
      user,
      db,
      (result: BulkGetResult) => result.docs.flatMap(okDocs),
      (result, can) => {
        if (!this.documentFilter.isReplicable(result.id)) {
          return undefined;
        }
        const docs = result.docs.filter((doc) =>
          okDocs(doc).every((ok) => isCleanTombstone(ok) || can('read', ok)),
        );
        // Only return results where at least one document is left
        if (docs.length === 0) {
          return undefined;
        }
        return { id: result.id, docs };
      },
    );
  }

  /**
   * Per-row permission filter for `_all_docs` responses.
   *
   * Used by the streaming `_all_docs` endpoint.
   */
  allDocsRowMapper(user: UserInfo, db: string): ArrayItemMapper {
    return this.permissionService.streamMapper(
      user,
      db,
      (row: DocMetaInf) => (row.doc ? [row.doc] : []),
      (row, can) => (this.isPermittedAllDocsRow(row, can) ? row : undefined),
    );
  }

  private isPermittedAllDocsRow(row: DocMetaInf, can: PermissionCheck) {
    if (!row.id) {
      // error entry for a missing key (e.g. {key, error: "not_found"})
      return true;
    }
    if (!this.documentFilter.isReplicable(row.id)) {
      return false;
    }
    return !row.doc || isCleanTombstone(row.doc) || can('read', row.doc);
  }

  /**
   * Filter, write and audit a bulk-docs request as one cohesive unit.
   *
   * The previously-fetched `existingDocs` (needed for permission checks) is
   * reused as the "before" state for the audit diff, so it never leaves the
   * service and the hot path fetches each existing doc only once.
   *
   * Docs the user may not write are not forwarded and get a `forbidden`
   * result instead, as CouchDB reports a doc rejected by validation.
   */
  async handleBulkDocs(
    request: BulkDocsRequest,
    user: UserInfo,
    db: string,
  ): Promise<BulkDocsResponse> {
    assertPlainDbName(db);
    const existingDocs = await this.fetchExistingDocs(request.docs, db);
    const can = await this.permissionService.checkerFor(user, db, request.docs);
    const decisions = this.decideWrites(request, user, existingDocs, db, can);
    const forwarded: BulkDocsRequest = {
      new_edits: request.new_edits,
      docs: request.docs.filter((_, i) => decisions[i] === 'forward'),
    };
    if (forwarded.docs.length === 0) {
      return this.toClientResponse(request, decisions, []);
    }

    const response = await firstValueFrom(
      this.couchdbService.post<BulkDocsResponse>(db, '_bulk_docs', forwarded),
    );
    await this.auditService.recordBulkWrite(
      db,
      forwarded,
      existingDocs,
      response,
      user,
    );
    await this.attachmentCleanupService.cleanupForBulkWrite(
      db,
      forwarded,
      response,
    );
    return this.toClientResponse(request, decisions, response);
  }

  /**
   * Add a `forbidden` result for each denied doc to CouchDB's response.
   *
   * With `new_edits: false` (replication) CouchDB lists only failed docs, and
   * an omitted doc counts as written - which is how non-replicable docs (e.g.
   * a client's local index definitions) are ignored without a failure.
   * Otherwise every submitted doc gets a result in its original position.
   */
  private toClientResponse(
    request: BulkDocsRequest,
    decisions: WriteDecision[],
    couchdbResponse: BulkDocsResponse,
  ): BulkDocsResponse {
    if (request.new_edits === false) {
      const denied = request.docs
        .filter((_, i) => decisions[i] === 'deny')
        .map((doc) => forbiddenResult(doc));
      return [...couchdbResponse, ...denied];
    }

    let next = 0;
    return request.docs.map((doc, i) =>
      decisions[i] === 'forward'
        ? couchdbResponse[next++]
        : forbiddenResult(doc),
    );
  }

  /**
   * Fetch the current revision of every doc in the request (for permission
   * checks and as the audit "before" state), keyed by `_id`.
   *
   * @throws BadGatewayException if CouchDB's answer has no list of rows, as it
   *   does not tell which docs exist
   */
  private async fetchExistingDocs(
    docs: DatabaseDocument[],
    db: string,
  ): Promise<Map<string, DatabaseDocument>> {
    const allDocsRequest: AllDocsRequest = {
      keys: docs.map((doc) => doc._id).filter((id): id is string => !!id),
    };
    const response = await firstValueFrom(
      this.couchdbService.post<AllDocsResponse>(
        db,
        '_all_docs',
        allDocsRequest,
        {
          include_docs: true,
        },
      ),
    );
    if (!Array.isArray(response?.rows)) {
      const error = new BadGatewayException(
        {
          error: 'bad_gateway',
          reason: 'unusable response from the database',
        },
        { cause: new Error(`CouchDB sent ${describeUnusableBody(response)}`) },
      );
      // not part of the response, only used to group the error in Sentry
      error.message = 'Lookup of existing docs returned no list of rows';
      throw error;
    }
    const existingDocs = new Map<string, DatabaseDocument>();
    for (const row of response.rows) {
      if (row.doc) {
        existingDocs.set(row.id, row.doc);
      }
    }
    return existingDocs;
  }

  /** Decide for each submitted doc (by position) whether it is forwarded to CouchDB. */
  private decideWrites(
    request: BulkDocsRequest,
    user: UserInfo,
    existingDocs: Map<string, DatabaseDocument>,
    db: string,
    can: PermissionCheck,
  ): WriteDecision[] {
    const attachmentsDb = isAttachmentsDb(db);
    const deniedIds: string[] = [];
    const deniedActions: Partial<Record<WriteAction, number>> = {};

    const decisions = request.docs.map((doc): WriteDecision => {
      if (!doc._id || !this.documentFilter.isReplicable(doc._id)) {
        return 'ignore';
      }
      const existingDoc = existingDocs.get(doc._id);
      const action = requiredAction(doc, existingDoc);
      const permitted =
        (!attachmentsDb || isNewDoc(doc, existingDoc)) &&
        can(action, existingDoc ?? doc);
      if (permitted) {
        return 'forward';
      }
      deniedIds.push(doc._id);
      deniedActions[action] = (deniedActions[action] ?? 0) + 1;
      return 'deny';
    });

    if (deniedIds.length > 0) {
      // The client gets a `forbidden` result for these, but its local copy
      // keeps the rejected change. Log to make this traceable.
      this.logger.warn(`_bulk_docs: refused doc(s) the user may not write`, {
        user: user?.name,
        ids: deniedIds,
        actions: deniedActions,
      });
    }

    return decisions;
  }

  /**
   * The docs of a `_find` response the user may read.
   * Needs the full docs, as the rules may have conditions on any field.
   *
   * Used by the streaming `_find` endpoint for each batch.
   */
  async permittedFindDocs(
    user: UserInfo,
    db: string,
    docs: DatabaseDocument[],
  ): Promise<DatabaseDocument[]> {
    const can = await this.permissionService.checkerFor(user, db, docs);
    return docs.filter(
      (doc) =>
        !!doc._id &&
        this.documentFilter.isReplicable(doc._id) &&
        can('read', doc),
    );
  }
}

/** The document of a successful `_bulk_get` result entry; errors have none. */
function okDocs(docResult: OkDoc | ErrorDoc): DatabaseDocument[] {
  return 'ok' in docResult ? [docResult.ok] : [];
}

/**
 * The kind of an unusable answer and CouchDB's `error` code, but no other content
 * (e.g. `reason`, ids or keys), as that can hold personal data of records.
 */
function describeUnusableBody(body: unknown): string {
  if (body === null) {
    return 'null';
  }
  if (typeof body === 'string') {
    return `string, ${body.length} characters`;
  }
  const error = (body as { error?: unknown } | undefined)?.error;
  if (typeof error === 'string') {
    return `object, error: ${error}`;
  }
  return Array.isArray(body) ? 'array' : typeof body;
}

/**
 * What happens to a submitted doc: written to CouchDB, refused (for missing
 * permissions or, in an attachments db, because it is not new, see {@link isNewDoc}),
 * or not writable through this proxy at all (no `_id` or a non-replicable prefix
 * such as `_design/`).
 */
type WriteDecision = 'forward' | 'deny' | 'ignore';

type WriteAction = 'create' | 'update' | 'delete';

/** The permission needed to write `updatedDoc`, checked against `existingDoc` if there is one. */
function requiredAction(
  updatedDoc: DatabaseDocument,
  existingDoc: DatabaseDocument | undefined,
): WriteAction {
  if (!existingDoc) {
    return 'create';
  }
  return updatedDoc._deleted ? 'delete' : 'update';
}

/**
 * Whether the write creates the doc. In an attachments db, clients may write a doc as
 * a whole only to create it (see {@link isAttachmentsDb}). A deletion never counts as
 * creating it, so it is refused as well, also if the entity is already deleted: only
 * the server deletes these docs (see {@link AttachmentCleanupService}).
 *
 * Single files are added to and removed from an existing doc through the attachment
 * endpoint instead (`<db>/<id>/<property>`, see `AttachmentController`).
 */
function isNewDoc(
  doc: DatabaseDocument,
  existingDoc: DatabaseDocument | undefined,
): boolean {
  return !existingDoc && !doc._deleted;
}

/**
 * A `_bulk_docs` result for a doc this proxy refuses to write.
 *
 * The reason is the same for every action, so it does not reveal whether
 * the doc already exists on the server.
 */
function forbiddenResult(doc: DatabaseDocument): DocError {
  return {
    id: doc._id,
    rev: doc._rev,
    error: 'forbidden',
    reason: 'missing permission to write this document',
  } as DocError;
}
