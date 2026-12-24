import { UserInfo } from '../restricted-endpoints/session/user-auth.dto';
import { DatabaseDocument } from '../restricted-endpoints/replication/bulk-document/couchdb-dtos/bulk-docs.dto';

/**
 * The kind of write that produced an audit record.
 *
 * `baseline` is a full-snapshot anchor written for an entity that has no prior
 * audit record yet, so the feature can be switched on for an existing system
 * without losing the starting point (see {@link AuditService}).
 */
export type AuditOperation = 'create' | 'update' | 'delete' | 'baseline';

/**
 * One audited write, as passed by a write path to {@link AuditService.record}.
 */
export interface AuditEntry {
  /**
   * The current winning revision fetched from CouchDB before the write
   * (the "before" side of the diff), or undefined when creating.
   *
   * MUST be a deep clone captured before any in-place mutation of the doc
   * (e.g. the PUT path's `applyPermissions` mutates the existing doc).
   */
  existingDoc?: DatabaseDocument;

  /**
   * The document as written (the "after" side of the diff). For a delete this
   * is the submitted doc with `_deleted`, or for a DELETE request (which has no
   * body) the existing doc marked `_deleted`.
   */
  newDoc: DatabaseDocument;

  /**
   * The new `_rev` of the written revision. On the bulk `new_edits:false` path
   * this comes from the submitted doc body; otherwise from the CouchDB response.
   */
  newRev?: string;

  operation: AuditOperation;
}

/**
 * The persisted audit document, stored in the derived `<db>-audit` database.
 *
 * `_id` encodes the entity id and timestamp for performant per-entity range
 * queries: `AuditRecord:<entityId>:<ISO-timestamp>:<new-rev>`.
 *
 * Owns the {@link AuditRecordEntity.ENTITY_TYPE} subject prefix (mirroring how ndb-core
 * entities expose their type): the proxy derives the CASL subject from the `_id`
 * prefix (`detectDocumentType` = `_id.split(':')[0]`), so audit docs are
 * classified as the dedicated subject `AuditRecord`, not as the source entity.
 */
export class AuditRecordEntity {
  /** CASL subject + `_id` prefix for all audit records */
  static readonly ENTITY_TYPE = 'AuditRecord';
 
  /**  the internal uuid of this AuditRecordEntity doc in the DB */
  _id!: string;

  /** the changed doc's `_id`, e.g. `Child:123` */
  entityId!: string;

  /** source db name, e.g. `app` */
  database!: string;

  operation!: AuditOperation;

  /**
   * new `_rev` of the written revision.
   *  (not the _rev of this AuditRecordEntity in the DB)
   */
  rev?: string;

  /**
   * the written rev's parent, from the `_revisions` ancestry of the submitted doc
   * or, for a file, of the stored attachments doc
   */
  parentRev?: string;

  /** SERVER-set time (never trusted from the client body) */
  timestamp!: string;

  /** SERVER-set from the authenticated UserInfo (never trusted from the body) */
  user!: { id: string; name: string; roles: string[] };

  /**
   * For create/update/delete: a jsondiffpatch delta (winning-rev -> written-rev).
   * For baseline: the full previous document (there is nothing to diff against).
   * For a file (`database` is `<db>-attachments`): a delta of the file's details by
   * property, compared to the parent revision of the attachments doc.
   */
  diff?: any;
}

/**
 * Build the audit-record `_id` prefix for a changed entity id, e.g.
 * `Child:123` -> `AuditRecord:Child:123`.
 */
export function auditIdPrefix(entityId: string): string {
  return `${AuditRecordEntity.ENTITY_TYPE}:${entityId}`;
}

/**
 * Build the deterministic audit record `_id`, prefixed with the
 * {@link AuditRecordEntity.ENTITY_TYPE} subject so the proxy classifies it as an audit
 * doc (not as the source entity): `AuditRecord:<entityId>:<timestamp>:<rev>`.
 */
export function buildAuditId(
  entityId: string,
  timestamp: string,
  rev: string | undefined,
): string {
  // full rev (not shortened) so records in a single same-timestamp batch
  // never collide on `_id`
  return `${auditIdPrefix(entityId)}:${timestamp}:${rev ?? 'na'}`;
}

/**
 * Map an authenticated {@link UserInfo} to the trimmed shape stored on records.
 */
export function auditUser(user: UserInfo): AuditRecordEntity['user'] {
  return { id: user?.id, name: user?.name, roles: user?.roles ?? [] };
}
