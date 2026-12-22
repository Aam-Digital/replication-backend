import { Duplex, Transform, TransformCallback } from 'stream';
import { parserStream } from 'stream-json';
import Assembler from 'stream-json/assembler.js';
import type { Token } from 'stream-json/parser.js';

/** token emitted by the stream-json parser (with packed keys/values) */
interface JsonToken {
  name: string;
  value?: string | boolean | null;
}

const VALUE_START_TOKENS = new Set([
  'startObject',
  'startArray',
  'stringValue',
  'numberValue',
  'trueValue',
  'falseValue',
  'nullValue',
]);

/**
 * Filters/transforms the items of the target array: returns the (possibly
 * transformed) item to include it in the output, or `undefined` to drop it.
 *
 * The batch form is for mapping that needs async lookups. Items are held back
 * until their batch is mapped, which keeps their order and the back-pressure.
 */
export type ArrayItemMapper =
  | ((item: any) => unknown)
  | { batchSize: number; mapBatch: (items: any[]) => Promise<unknown[]> };

export interface JsonArrayFilterOptions {
  /** name of the top-level array field whose items are filtered/transformed */
  arrayField: string;
  mapItem: ArrayItemMapper;
}

/**
 * Creates a stream-json parser configured for {@link JsonArrayFilterTransform}
 * (packed keys/values only).
 */
export function jsonTokenParser(): Duplex {
  return parserStream({
    packValues: true,
    packKeys: true,
    streamValues: false,
    streamKeys: false,
  });
}

/**
 * Re-serializes a JSON *object* incrementally from a stream-json token
 * stream, applying a filter/transform to each element of one top-level
 * array field while passing all other fields through unchanged — without
 * ever holding the whole document (or the whole array) in memory.
 *
 * Envelope fields may appear before and/or after the array (e.g. CouchDB
 * sends `total_rows` before `rows`, but `bookmark` after `docs`).
 *
 * Input: stream-json tokens (objectMode, from {@link jsonTokenParser}).
 * Output: JSON text chunks.
 *
 * If the token stream ends before the root object is closed (truncated
 * upstream response), the stream errors — propagated by `stream.pipeline`
 * so an incomplete upstream response never yields valid-looking output.
 */
export class JsonArrayFilterTransform extends Transform {
  private mode: 'init' | 'members' | 'value' | 'items' | 'done' = 'init';
  private pendingKey = '';
  private firstMember = true;
  private firstItem = true;
  private assembler?: Assembler;
  private valueDepth = 0;
  private batch: unknown[] = [];

  constructor(private readonly options: JsonArrayFilterOptions) {
    super({ writableObjectMode: true, readableObjectMode: false });
  }

  _transform(token: JsonToken, _enc: string, callback: TransformCallback) {
    try {
      const pending = this.processToken(token);
      if (pending) {
        pending.then(() => callback(), callback);
      } else {
        callback();
      }
    } catch (error) {
      callback(error as Error);
    }
  }

  _flush(callback: TransformCallback) {
    if (this.mode !== 'done') {
      callback(
        new Error('Unexpected end of JSON stream (truncated upstream body)'),
      );
      return;
    }
    callback();
  }

  private processToken(token: JsonToken): Promise<void> | void {
    switch (this.mode) {
      case 'init':
        if (token.name !== 'startObject') {
          throw new Error(
            `Expected a JSON object as response root, got token "${token.name}"`,
          );
        }
        this.push('{');
        this.mode = 'members';
        return;

      case 'members':
        if (token.name === 'keyValue') {
          this.pendingKey = token.value as string;
          this.mode = 'value';
          this.assembler = undefined;
          return;
        }
        if (token.name === 'endObject') {
          this.push('}');
          this.mode = 'done';
          return;
        }
        throw new Error(`Unexpected token "${token.name}" in object`);

      case 'value':
        if (
          !this.assembler &&
          this.pendingKey === this.options.arrayField &&
          token.name === 'startArray'
        ) {
          // the target array: stream its items individually
          this.pushMemberPrefix();
          this.push(JSON.stringify(this.pendingKey) + ':[');
          this.mode = 'items';
          this.firstItem = true;
          return;
        }
        this.consumeValueToken(token, (value) => {
          this.pushMemberPrefix();
          this.push(JSON.stringify(this.pendingKey) + ':');
          this.push(JSON.stringify(value) ?? 'null');
          this.mode = 'members';
        });
        return;

      case 'items':
        return this.processItemToken(token);

      case 'done':
        throw new Error(`Unexpected token "${token.name}" after JSON root`);
    }
  }

  private processItemToken(token: JsonToken): Promise<void> | void {
    if (!this.assembler && token.name === 'endArray') {
      const closeArray = () => {
        this.push(']');
        this.mode = 'members';
      };
      const pending = this.mapBatch();
      return pending ? pending.then(closeArray) : closeArray();
    }
    return this.consumeValueToken(token, (item) => this.mapItem(item));
  }

  private mapItem(item: unknown): Promise<void> | void {
    const mapper = this.options.mapItem;
    if (typeof mapper === 'function') {
      this.pushItem(mapper(item));
      return;
    }
    this.batch.push(item);
    if (this.batch.length >= mapper.batchSize) {
      return this.mapBatch();
    }
  }

  /** Map and push the items held back for the batch mapper, if any. */
  private mapBatch(): Promise<void> | void {
    const mapper = this.options.mapItem;
    if (typeof mapper === 'function' || this.batch.length === 0) {
      return;
    }
    const items = this.batch;
    this.batch = [];
    return mapper
      .mapBatch(items)
      .then((mapped) => mapped.forEach((item) => this.pushItem(item)));
  }

  private pushItem(mapped: unknown) {
    if (mapped === undefined) {
      return;
    }
    if (!this.firstItem) {
      this.push(',');
    }
    this.push(JSON.stringify(mapped));
    this.firstItem = false;
  }

  /**
   * Feed a token into the per-value assembler, invoking `onComplete`
   * with the assembled JS value once it is finished.
   */
  private consumeValueToken(
    token: JsonToken,
    onComplete: (value: unknown) => Promise<void> | void,
  ): Promise<void> | void {
    if (!this.assembler) {
      if (!VALUE_START_TOKENS.has(token.name)) {
        throw new Error(`Unexpected token "${token.name}", expected a value`);
      }
      this.assembler = new Assembler();
      this.valueDepth = 0;
    }

    this.assembler.consume(token as Token);
    if (token.name === 'startObject' || token.name === 'startArray') {
      this.valueDepth++;
    } else if (token.name === 'endObject' || token.name === 'endArray') {
      this.valueDepth--;
    }

    if (this.valueDepth === 0) {
      const value = this.assembler.current;
      this.assembler = undefined;
      return onComplete(value);
    }
  }

  private pushMemberPrefix() {
    if (!this.firstMember) {
      this.push(',');
    }
    this.firstMember = false;
  }
}
