import { HttpException, HttpStatus } from '@nestjs/common';
import { DatabaseDocument } from './couchdb-dtos/bulk-docs.dto';

/** All fields are applied to each returned doc, so a longer list would block the event loop. */
const MAX_FIELDS = 1000;

/**
 * The projection for the `fields` of a `_find` request, following the rules of CouchDB:
 * no or empty `fields` select the whole doc, dots address nested values (`\.` is a
 * literal dot) and missing values are left out. More than {@link MAX_FIELDS} are refused.
 */
export function fieldsProjection(
  fields: unknown,
): (doc: DatabaseDocument) => DatabaseDocument {
  if (fields === undefined) {
    return (doc) => doc;
  }
  if (!Array.isArray(fields)) {
    throw badRequest('invalid_fields', 'Fields must be an array of strings');
  }
  if (fields.length === 0) {
    return (doc) => doc;
  }

  if (fields.length > MAX_FIELDS) {
    throw badRequest(
      'invalid_fields',
      `At most ${MAX_FIELDS} fields are allowed`,
    );
  }

  const paths = fields.map(parseField);
  return (doc) => {
    const result = emptyObject();
    for (const path of paths) {
      const value = valueAt(doc, path);
      if (value !== undefined) {
        setValueAt(result, path, value);
      }
    }
    return result;
  };
}

function parseField(field: unknown): string[] {
  if (typeof field !== 'string') {
    throw badRequest('invalid_field', 'Each field must be a string');
  }
  const segments = field.split(/(?<!\\)\./);
  if (segments.includes('')) {
    throw badRequest('invalid_field_name', `Invalid field name: ${field}`);
  }
  return segments.map((segment) => segment.replaceAll('\\', ''));
}

function valueAt(doc: DatabaseDocument, path: string[]): unknown {
  let value: unknown = doc;
  for (const key of path) {
    if (
      typeof value !== 'object' ||
      value === null ||
      !Object.hasOwn(value, key) ||
      (Array.isArray(value) && key === 'length')
    ) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Array elements are also set in an object, by their index, as CouchDB does. */
function setValueAt(
  target: Record<string, unknown>,
  path: string[],
  value: unknown,
): void {
  for (const key of path.slice(0, -1)) {
    target[key] ??= emptyObject();
    target = target[key] as Record<string, unknown>;
  }
  target[path[path.length - 1]] = value;
}

/** without prototype, so that any field name is a plain property */
function emptyObject(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function badRequest(error: string, reason: string): HttpException {
  return new HttpException({ error, reason }, HttpStatus.BAD_REQUEST);
}
