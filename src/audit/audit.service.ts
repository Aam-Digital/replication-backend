import { Injectable, Logger } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import { omit, pick } from 'lodash';
import * as jsondiffpatch from 'jsondiffpatch';
import {
  entityDbOf,
  isAttachmentsDb,
} from '../couchdb/attachment-cleanup.service';
import { CouchdbService } from '../couchdb/couchdb.service';
import { UserInfo } from '../restricted-endpoints/session/user-auth.dto';
import {
  BulkDocsRequest,
  BulkDocsResponse,
  DatabaseDocument,
  DocError,
  DocSuccess,
} from '../restricted-endpoints/replication/bulk-document/couchdb-dtos/bulk-docs.dto';
import { AllDocsResponse } from '../restricted-endpoints/replication/bulk-document/couchdb-dtos/all-docs.dto';
import { auditDbFor, isAuditDb, isReplicableId } from './audit.config';
import {
  AuditEntry,
  AuditRecordEntity,
  auditIdPrefix,
  auditUser,
  buildAuditId,
} from './audit-record.dto';

/**
 * Internal CouchDB noise excluded before diffing. The frontend-set `updated`
 * and `created` metadata (`{ at, by }`) are deliberately KEPT — they carry the
 * client's local edit time and claimed author, distinct information not
 * recoverable elsewhere.
 */
const IGNORED_DIFF_FIELDS = [
  '_rev',
  '_revisions',
  '_conflicts',
  '_attachments',
];

/** The parts of a CouchDB attachment stub that describe the file. */
const AUDITED_FILE_DETAILS = ['content_type', 'length', 'digest'];

/**
 * Contract for recording entity writes to the audit log.
 *
 * {@link AuditModule} selects the implementation from the `AUDIT_ENABLED`
 * flag: {@link DefaultAuditService} when enabled, {@link NoopAuditService} when
 * disabled. Consumers inject this abstract type and never branch on the flag
 * themselves.
 */
export abstract class AuditService {
  /** see {@link DefaultAuditService.record} */
  abstract record(
    db: string,
    entries: AuditEntry[],
    user: UserInfo,
  ): Promise<void>;

  /** see {@link DefaultAuditService.recordBulkWrite} */
  abstract recordBulkWrite(
    db: string,
    written: BulkDocsRequest,
    existingDocs: Map<string, DatabaseDocument>,
    response: BulkDocsResponse,
    user: UserInfo,
  ): Promise<void>;

  /** see {@link DefaultAuditService.recordFileChange} */
  abstract recordFileChange(
    attachmentsDb: string,
    docId: string,
    property: string,
    newRev: string,
    user: UserInfo,
  ): Promise<void>;
}

/**
 * Records every entity write to a separate, client-inaccessible `<db>-audit`
 * database. Provided only when auditing is enabled (see {@link AuditModule});
 * otherwise {@link NoopAuditService} is wired in its place, so this class is
 * free of feature-flag checks.
 *
 * Writes are best-effort-but-logged: a failed audit write never blocks
 * or fails the original entity write.
 */
@Injectable()
export class DefaultAuditService extends AuditService {
  private readonly logger = new Logger(DefaultAuditService.name);

  private readonly diffPatcher = jsondiffpatch.create({
    // identify array elements by their entity id so moves/edits diff sanely
    objectHash: (obj: any) => obj?._id ?? obj?.id ?? obj?.name,
    arrays: { detectMove: false },
  });

  /** audit dbs already known to exist, to avoid repeated create calls */
  private readonly ensuredDbs = new Set<string>();

  constructor(private readonly couchdbService: CouchdbService) {
    super();
  }

  /**
   * Record the given writes to the derived `<db>-audit` database.
   *
   * No-op when there is nothing replicable to audit. The first change to a
   * previously-unaudited entity additionally emits a full-snapshot `baseline`
   * record so history is not lost when the feature is switched on for an
   * existing system.
   *
   * @param db source database name (e.g. `app`)
   * @param entries the writes performed against `db`
   * @param user the authenticated user (server-trusted "who")
   */
  async record(
    db: string,
    entries: AuditEntry[],
    user: UserInfo,
  ): Promise<void> {
    if (isAuditDb(db)) {
      // never audit the audit db itself
      return;
    }

    /**
     * Keep only auditable entries. This is NOT an "is new entity" check:
     * creates, updates and deletes all carry a `newDoc` (a delete's `newDoc` is
     * the tombstone with `_deleted: true`), so none of them are filtered out
     * here — the create-vs-update distinction is made later via `existingDoc`.
     * The `newDoc` guard only drops malformed/empty entries and narrows the type
     * so `newDoc._id` is reachable for the `isReplicableId` check (which skips
     * CouchDB-internal docs like `_design/`/`_local/`).
     */
    const relevant = (entries ?? []).filter(
      (entry) => entry?.newDoc && isReplicableId(entry.newDoc._id),
    );
    if (relevant.length === 0) {
      return;
    }

    await this.bestEffort(db, async () => {
      const auditDb = auditDbFor(db);
      await this.ensureDb(auditDb);

      // SERVER-set timestamp, never trusted from the client body
      const timestamp = new Date().toISOString();
      const records: AuditRecordEntity[] = [];

      for (const entry of relevant) {
        // non-null: the isReplicableId filter above guarantees a truthy _id
        const entityId = entry.newDoc._id!;
        if (
          entry.existingDoc &&
          (await this.needsBaseline(auditDb, entityId, entry))
        ) {
          records.push(
            this.buildBaseline(
              db,
              entityId,
              entry.existingDoc,
              user,
              timestamp,
            ),
          );
        }
        records.push(
          this.buildEntityRecord(db, entityId, entry, user, timestamp),
        );
      }

      await this.saveRecords(auditDb, records);
    });
  }

  /**
   * Record the upload, replacement or removal of a single file.
   *
   * The record is written to the audit database of the file's entity (not of
   * the attachments database), so that one query finds all changes of an
   * entity. Its `database` tells it apart from a change of the entity itself.
   * It holds the details of the file by property, never its content.
   *
   * @param attachmentsDb the database the file is stored in (`<db>-attachments`)
   * @param docId id of the entity and of its attachments document
   * @param property of the entity the file belongs to
   * @param newRev revision of the attachments document written by the change
   * @param user the authenticated user (server-trusted "who")
   */
  async recordFileChange(
    attachmentsDb: string,
    docId: string,
    property: string,
    newRev: string,
    user: UserInfo,
  ): Promise<void> {
    if (!isAttachmentsDb(attachmentsDb)) {
      return;
    }

    await this.bestEffort(attachmentsDb, async () => {
      // compare exactly the written revision and its parent: other files of
      // the same document may have been changed in the meantime
      const newDoc = await this.getRevision(attachmentsDb, docId, newRev);
      const parentRev = this.parentRevOf(newDoc);
      const oldDoc = parentRev
        ? await this.getRevision(attachmentsDb, docId, parentRev)
        : undefined;
      const diff = this.diffPatcher.diff(
        this.fileDetails(oldDoc, property),
        this.fileDetails(newDoc, property),
      );
      if (!diff) {
        // the same file was uploaded again
        return;
      }

      const db = entityDbOf(attachmentsDb);
      const auditDb = auditDbFor(db);
      await this.ensureDb(auditDb);

      const timestamp = new Date().toISOString();
      const records: AuditRecordEntity[] = [];
      if (await this.isFirstAuditFor(auditDb, docId)) {
        // the baseline has to exist before any other record: later changes of
        // the entity only add one if there is no audit record yet
        const entity = await firstValueFrom(this.couchdbService.get(db, docId));
        records.push(this.buildBaseline(db, docId, entity, user, timestamp));
      }
      records.push(
        this.buildRecord(docId, user, timestamp, {
          database: attachmentsDb,
          operation: 'update',
          rev: newRev,
          parentRev,
          diff,
        }),
      );

      await this.saveRecords(auditDb, records);
    });
  }

  private getRevision(
    db: string,
    docId: string,
    rev: string,
  ): Promise<DatabaseDocument> {
    return firstValueFrom(
      this.couchdbService.get(db, docId, { rev, revs: true }),
    );
  }

  /** the details of one file by its property, empty if there is no such file */
  private fileDetails(
    doc: DatabaseDocument | undefined,
    property: string,
  ): Record<string, unknown> {
    const files = doc?._attachments as Record<string, object> | undefined;
    const stub = files?.[property];
    return stub ? { [property]: pick(stub, AUDITED_FILE_DETAILS) } : {};
  }

  /** Run an audit write, logging a failure without failing the original write. */
  private async bestEffort(
    db: string,
    write: () => Promise<void>,
  ): Promise<void> {
    try {
      await write();
    } catch (err) {
      // Normalization must itself never throw (JSON.stringify can throw on
      // circular throwables).
      const reason = this.errorReason(err);
      this.logger.error('Failed to write audit records', {
        db,
        reason,
        stack: err instanceof Error ? err.stack : undefined,
      });
    }
  }

  /**
   * Record an audited bulk write: derive the audit entries from a `_bulk_docs`
   * response and persist them via {@link record}.
   *
   * `new_edits === false` (PouchDB push): CouchDB returns ONLY failed docs, so a
   * doc is successful when absent from the error list and its new `_rev` comes
   * from the submitted body. Otherwise the response carries `{ ok, rev }` per
   * doc and the rev comes from there. Conflicts/errors are skipped in both.
   *
   * @param written the (already permission-filtered) bulk request that was sent
   * @param existingDocs current revisions fetched before the write (diff "before")
   * @param response the CouchDB `_bulk_docs` response
   */
  async recordBulkWrite(
    db: string,
    written: BulkDocsRequest,
    existingDocs: Map<string, DatabaseDocument>,
    response: BulkDocsResponse,
    user: UserInfo,
  ): Promise<void> {
    return this.record(
      db,
      this.buildBulkEntries(written, existingDocs, response),
      user,
    );
  }

  private buildBulkEntries(
    written: BulkDocsRequest,
    existingDocs: Map<string, DatabaseDocument>,
    response: BulkDocsResponse,
  ): AuditEntry[] {
    const { errorIds, revById } = this.indexBulkResponse(response);
    const newEditsFalse = written.new_edits === false;
    return written.docs
      .map((doc) =>
        this.toAuditEntry(doc, existingDocs, errorIds, revById, newEditsFalse),
      )
      .filter((entry): entry is AuditEntry => entry !== null);
  }

  /** Index the `_bulk_docs` response into errored ids and successful revs. */
  private indexBulkResponse(response: BulkDocsResponse) {
    const errorIds = new Set<string>();
    const revById = new Map<string, string>();
    for (const result of response ?? []) {
      if ((result as DocError).error) {
        errorIds.add(result.id);
      } else {
        revById.set(result.id, (result as DocSuccess).rev);
      }
    }
    return { errorIds, revById };
  }

  /** Build a single audit entry, or null if the doc was not successfully written. */
  private toAuditEntry(
    doc: DatabaseDocument,
    existingDocs: Map<string, DatabaseDocument>,
    errorIds: Set<string>,
    revById: Map<string, string>,
    newEditsFalse: boolean,
  ): AuditEntry | null {
    const id = doc._id;
    if (!id) {
      return null;
    }
    const succeeded = newEditsFalse ? !errorIds.has(id) : revById.has(id);
    if (!succeeded) {
      return null;
    }
    const existingDoc = existingDocs.get(id);
    let operation: AuditEntry['operation'];
    if (doc._deleted) {
      operation = 'delete';
    } else if (existingDoc) {
      operation = 'update';
    } else {
      operation = 'create';
    }
    return {
      existingDoc,
      newDoc: doc,
      newRev: newEditsFalse ? doc._rev : revById.get(id),
      operation,
    };
  }

  /**
   * A baseline snapshot is needed when an existing entity is changed for the
   * first time after the feature was activated (no prior audit record).
   * Creates skip the baseline — the create record is itself the anchor.
   */
  private async needsBaseline(
    auditDb: string,
    entityId: string,
    entry: AuditEntry,
  ): Promise<boolean> {
    if (!entry.existingDoc || entry.operation === 'create') {
      return false;
    }
    return this.isFirstAuditFor(auditDb, entityId);
  }

  /**
   * Cheap range query: does any audit record already exist for this entity?
   */
  private async isFirstAuditFor(
    auditDb: string,
    entityId: string,
  ): Promise<boolean> {
    try {
      const prefix = auditIdPrefix(entityId);
      const response = await firstValueFrom(
        this.couchdbService.get<AllDocsResponse>(auditDb, '_all_docs', {
          startkey: JSON.stringify(`${prefix}:`),
          endkey: JSON.stringify(`${prefix}:￰`),
          limit: 1,
        }),
      );
      return (response.rows?.length ?? 0) === 0;
    } catch {
      // a lookup failure must not synthesize a spurious baseline; assume the
      // entity is already audited and skip the baseline
      return false;
    }
  }

  private buildBaseline(
    db: string,
    entityId: string,
    existingDoc: DatabaseDocument,
    user: UserInfo,
    timestamp: string,
  ): AuditRecordEntity {
    return this.buildRecord(entityId, user, timestamp, {
      database: db,
      operation: 'baseline',
      rev: existingDoc._rev,
      parentRev: this.parentRevOf(existingDoc),
      // full snapshot, not a delta — there is nothing to diff against
      diff: this.clean(existingDoc),
    });
  }

  private buildEntityRecord(
    db: string,
    entityId: string,
    entry: AuditEntry,
    user: UserInfo,
    timestamp: string,
  ): AuditRecordEntity {
    return this.buildRecord(entityId, user, timestamp, {
      database: db,
      operation: entry.operation,
      rev: entry.newRev ?? entry.newDoc._rev,
      parentRev: this.parentRevOf(entry.newDoc),
      // winning-rev -> written-rev delta (see caveat in the plan)
      diff: this.diffPatcher.diff(
        this.clean(entry.existingDoc),
        this.clean(entry.newDoc),
      ),
    });
  }

  /** Complete the details of a change to the format all audit records share. */
  private buildRecord(
    entityId: string,
    user: UserInfo,
    timestamp: string,
    change: Pick<
      AuditRecordEntity,
      'database' | 'operation' | 'rev' | 'parentRev' | 'diff'
    >,
  ): AuditRecordEntity {
    return {
      _id: buildAuditId(entityId, timestamp, change.rev),
      entityId,
      timestamp,
      user: auditUser(user),
      ...change,
    };
  }

  private async saveRecords(
    auditDb: string,
    records: AuditRecordEntity[],
  ): Promise<void> {
    await firstValueFrom(
      this.couchdbService.post(auditDb, '_bulk_docs', { docs: records }),
    );
  }

  /**
   * Read the parent of a doc's revision from its `_revisions` ancestry, which
   * PouchDB pushes with leaf revs and CouchDB returns for `revs=true`.
   */
  private parentRevOf(doc: DatabaseDocument): string | undefined {
    const revisions = doc?._revisions;
    if (!revisions?.ids || revisions.ids.length < 2 || revisions.start < 1) {
      return undefined;
    }
    return `${revisions.start - 1}-${revisions.ids[1]}`;
  }

  /**
   * Strip internal CouchDB noise before diffing. Returns undefined unchanged
   * (so create diffs treat a missing "before" as empty).
   */
  private clean(
    doc: DatabaseDocument | undefined,
  ): DatabaseDocument | undefined {
    if (!doc) {
      return undefined;
    }
    return omit(doc, IGNORED_DIFF_FIELDS) as DatabaseDocument;
  }

  /** Non-throwing error-to-string for best-effort logging. */
  private errorReason(err: unknown): string {
    if (err instanceof Error) {
      return err.message;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }

  private async ensureDb(auditDb: string): Promise<void> {
    if (this.ensuredDbs.has(auditDb)) {
      return;
    }
    await firstValueFrom(this.couchdbService.createDb(auditDb));
    this.ensuredDbs.add(auditDb);
  }
}
