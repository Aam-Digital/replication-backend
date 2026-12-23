import { DatabaseDocument } from '../../replication/bulk-document/couchdb-dtos/bulk-docs.dto';

/**
 * DTOs for CouchDB's `_design/<ddoc>/_view/<view>` endpoint.
 * This is a subset of what is supported by CouchDB.
 * Support on params not mentioned here might not be given.
 *
 * see https://docs.couchdb.org/en/stable/api/ddoc/views.html
 */

/**
 * Query parameters accepted on a view request. Values arrive as raw
 * query-string strings (Express does not parse them) and keep CouchDB's own
 * JSON-encoded-string wire format (e.g. `startkey=%22foo%22`) rather than
 * being decoded here.
 *
 * For users with restricted read permissions, `include_docs`, `limit` and
 * `skip` can be replaced and `attachments` removed in the request to CouchDB.
 * Everything else CouchDB accepts (`key`, `startkey`, `endkey`, `descending`,
 * `group`, ...) is forwarded unchanged via the index signature.
 */
export interface ViewQueryParams {
  /**
   * Whether to return the full document with each row.
   *
   * A string because query params are text (`"true"`, in any casing, instead of
   * `true`), and an array if the client repeats the param.
   */
  include_docs?: string | string[];
  limit?: string;
  skip?: string;
  [key: string]: unknown;
}

export interface ViewResponseRow {
  /** missing in reduced results */
  id: string;
  key?: unknown;
  value?: Record<string, unknown> | null;
  doc?: DatabaseDocument | null;
  deleted?: boolean;
}

export interface ViewResponse {
  total_rows?: number;
  offset?: number;
  rows: ViewResponseRow[];
  [key: string]: unknown;
}
