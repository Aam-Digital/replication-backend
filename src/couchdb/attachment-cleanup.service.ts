import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import { CouchdbService } from './couchdb.service';
import { AllDocsResponse } from '../restricted-endpoints/replication/bulk-document/couchdb-dtos/all-docs.dto';
import {
  BulkDocsRequest,
  BulkDocsResponse,
  DocError,
} from '../restricted-endpoints/replication/bulk-document/couchdb-dtos/bulk-docs.dto';

/**
 * Whether `db` holds the files of the entities of another database (`<db>-attachments`).
 *
 * A whole document there is only ever deleted by this server, some time after its
 * entity was deleted (see {@link AttachmentCleanupService}). Clients may create it and
 * add or remove single files, but not delete or overwrite the whole document: either
 * would destroy all files of a record that itself was not changed at all.
 */
export function isAttachmentsDb(db: string): boolean {
  return db.endsWith('-attachments');
}

/** The database holding the entities whose files are stored in `attachmentsDb`. */
export function entityDbOf(attachmentsDb: string): string {
  return attachmentsDb.replace(/-attachments$/, '');
}

/**
 * CouchDB's rule for database names (plus `_` system databases), without `/`:
 * a name CouchDB reads exactly as this server does.
 */
const PLAIN_DB_NAME = /^_?[a-z][a-z0-9_$()+-]*$/;

/**
 * Reject a database name that CouchDB could read differently than this server does,
 * before {@link isAttachmentsDb} or a permission check relies on it.
 *
 * The route param is decoded once and then forwarded to CouchDB as is, which decodes
 * it again: `app%2Dattachments` would pass the check but reach `app-attachments`.
 * A decoded `/` would add a path segment, and CouchDB ignores empty ones.
 */
export function assertPlainDbName(db: string): void {
  if (!PLAIN_DB_NAME.test(db)) {
    throw new BadRequestException(
      'illegal_database_name',
      'Invalid database name',
    );
  }
}

/** How long the files of a deleted entity are kept, so that they survive an undo. */
export const ATTACHMENT_CLEANUP_DELAY_MS = 10 * 60 * 1000;

/**
 * Deletes the `<db>-attachments` document that belongs to an entity some time
 * after the entity itself has been deleted from `<db>`
 * (see {@link ATTACHMENT_CLEANUP_DELAY_MS}), so files don't outlive their
 * entity (see the permission-race described in
 * https://github.com/Aam-Digital/replication-backend/issues/317: deleting
 * client-side races replication and can leave attachments permanently
 * undeletable through the normal API).
 *
 * Best-effort: a failure here must never fail the entity delete that
 * triggered it, and a restart during the delay leaves the files behind.
 * Existing orphans left by earlier deletes (or by a cleanup that failed) are
 * handled separately by a manual sweep, not retried here.
 */
@Injectable()
export class AttachmentCleanupService implements OnModuleDestroy {
  private readonly logger = new Logger(AttachmentCleanupService.name);

  /** The latest timer of each deleted entity, by `<db>/<id>`. */
  private readonly pendingCleanups = new Map<string, NodeJS.Timeout>();

  constructor(private readonly couchdbService: CouchdbService) {}

  onModuleDestroy(): void {
    this.pendingCleanups.forEach((timer) => clearTimeout(timer));
    this.pendingCleanups.clear();
  }

  /**
   * Schedule deleting the `<db>-attachments` documents for the given (already
   * deleted) entity ids. Entities restored until then keep their files, and
   * deleting an entity again restarts its delay.
   */
  cleanupForDeletedDocs(db: string, docIds: string[]): void {
    if (docIds.length === 0) {
      return;
    }

    // the same id can appear more than once in a bulk write
    const uniqueIds = [...new Set(docIds)];
    const timer = setTimeout(() => {
      const dueIds = this.takeDueIds(db, uniqueIds, timer);
      if (dueIds.length > 0) {
        void this.deleteAttachmentsDocs(db, dueIds);
      }
    }, ATTACHMENT_CLEANUP_DELAY_MS).unref();
    uniqueIds.forEach((id) => this.pendingCleanups.set(`${db}/${id}`, timer));
  }

  /** The ids that were not deleted again after `timer` was started. */
  private takeDueIds(
    db: string,
    docIds: string[],
    timer: NodeJS.Timeout,
  ): string[] {
    const dueIds = docIds.filter(
      (id) => this.pendingCleanups.get(`${db}/${id}`) === timer,
    );
    dueIds.forEach((id) => this.pendingCleanups.delete(`${db}/${id}`));
    return dueIds;
  }

  private async deleteAttachmentsDocs(
    db: string,
    docIds: string[],
  ): Promise<void> {
    const attachmentsDb = `${db}-attachments`;
    try {
      const confirmedIds = await this.filterStillDeleted(db, docIds);
      if (confirmedIds.length === 0) {
        return;
      }

      const revs = await firstValueFrom(
        this.couchdbService.post<AllDocsResponse>(attachmentsDb, '_all_docs', {
          keys: confirmedIds,
        }),
      );
      const docs = (revs.rows ?? [])
        // unknown keys come back as {key, error: "not_found"} rows without a value
        .filter((row) => row.value?.rev && !row.value.deleted)
        .map((row) => ({ _id: row.id, _rev: row.value.rev, _deleted: true }));
      if (docs.length === 0) {
        return;
      }
      const result = await firstValueFrom(
        this.couchdbService.post<BulkDocsResponse>(
          attachmentsDb,
          '_bulk_docs',
          {
            docs,
          },
        ),
      );
      this.logResult(attachmentsDb, result);
    } catch (err) {
      if (
        err instanceof HttpException &&
        err.getStatus() === HttpStatus.NOT_FOUND
      ) {
        // not every db has an attachments db
        return;
      }
      this.logger.warn(
        `Failed to clean up ${attachmentsDb} for ${docIds.length} deleted doc(s)`,
        { docIds, error: err instanceof Error ? err.message : err },
      );
    }
  }

  /**
   * A delete tombstone can be accepted as a non-winning revision when the
   * same document has a conflicting, still-live edit - offline conflicts are
   * a normal occurrence for a syncing app, and CouchDB reports that as a
   * plain success, not an error. The entity can also have been restored since.
   * Re-checking `db` right before deleting confirms it is actually gone.
   */
  private async filterStillDeleted(
    db: string,
    docIds: string[],
  ): Promise<string[]> {
    const response = await firstValueFrom(
      this.couchdbService.post<AllDocsResponse>(db, '_all_docs', {
        keys: docIds,
      }),
    );
    return (response.rows ?? [])
      .filter((row) => row.value?.deleted)
      .map((row) => row.id);
  }

  private logResult(attachmentsDb: string, result: BulkDocsResponse): void {
    const failures = result.filter(
      (entry): entry is DocError => !!(entry as DocError).error,
    );
    const deletedCount = result.length - failures.length;
    if (deletedCount > 0) {
      this.logger.log(
        `Deleted ${deletedCount} attachment doc(s) of deleted records in ${attachmentsDb}`,
      );
    }
    if (failures.length > 0) {
      this.logger.warn(
        `Failed to delete ${failures.length} attachment doc(s) in ${attachmentsDb}`,
        { failures },
      );
    }
  }

  /**
   * Same as {@link cleanupForDeletedDocs}, but derived from a `_bulk_docs`
   * write: only the docs that were both marked `_deleted` and actually
   * succeeded are cleaned up.
   */
  cleanupForBulkWrite(
    db: string,
    written: BulkDocsRequest,
    response: BulkDocsResponse,
  ): void {
    const deletedIds = this.successfullyDeletedIds(written, response);
    this.cleanupForDeletedDocs(db, deletedIds);
  }

  /**
   * With `new_edits: false` (replicated/PouchDB-pushed writes) CouchDB's
   * `_bulk_docs` response lists only the docs that FAILED, keyed by the
   * caller-assigned (id, rev) of the exact revision that failed - matched
   * here by (id, rev) rather than id alone, since the same id can appear
   * more than once in one batch (e.g. two conflicting leaf revisions of the
   * same entity pushed together) and an id-only match would misattribute
   * one doc's error to the other.
   *
   * With `new_edits: true`, CouchDB instead returns exactly one result per
   * submitted doc, in the same order, with a server-assigned rev that never
   * equals the submitted one - paired here by position instead.
   */
  private successfullyDeletedIds(
    written: BulkDocsRequest,
    response: BulkDocsResponse,
  ): string[] {
    if (written.new_edits === false) {
      const erroredRevs = new Set(
        (response ?? [])
          .filter((entry): entry is DocError => !!(entry as DocError).error)
          .map((entry) => this.revKey(entry.id, entry.rev)),
      );
      return written.docs
        .filter((doc) => doc._deleted && doc._id && doc._rev)
        .filter((doc) => !erroredRevs.has(this.revKey(doc._id!, doc._rev!)))
        .map((doc) => doc._id!);
    }

    return written.docs
      .map((doc, i) => ({ doc, result: response?.[i] }))
      .filter(({ doc }) => doc._deleted && doc._id)
      .filter(({ result }) => !!result && !(result as DocError).error)
      .map(({ doc }) => doc._id!);
  }

  private revKey(id: string, rev: string): string {
    return `${id}\u0000${rev}`;
  }
}
