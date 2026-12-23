import { DatabaseDocument } from '../bulk-document/couchdb-dtos/bulk-docs.dto';

const TOMBSTONE_PROPERTIES = ['_id', '_rev', '_deleted', '_revisions'];

/**
 * Whether a doc is a deletion without any content (attachments count as content).
 * It can be forwarded to anyone, letting PouchDB delete the doc locally.
 */
export function isCleanTombstone(doc: DatabaseDocument): boolean {
  return (
    !!doc._deleted &&
    Object.keys(doc).every((key) => TOMBSTONE_PROPERTIES.includes(key))
  );
}
