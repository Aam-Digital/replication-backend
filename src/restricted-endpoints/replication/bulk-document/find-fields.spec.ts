import { HttpException } from '@nestjs/common';
import { fieldsProjection } from './find-fields';

describe('fieldsProjection', () => {
  const doc = {
    _id: 'Child:1',
    name: 'child',
    empty: null,
    address: { city: 'Berlin', geo: { lat: 1, lon: 2 } },
    'a.b': 'dotted',
    tags: ['x', { id: 'y' }],
  };

  // expected values follow CouchDB's mango_fields / mango_doc
  it.each<[string, unknown, unknown]>([
    ['no fields', undefined, doc],
    ['an empty list', [], doc],
    ['top-level fields', ['_id', 'name'], { _id: 'Child:1', name: 'child' }],
    ['a null value', ['empty'], { empty: null }],
    ['missing fields', ['x', 'address.x', 'name.x', 'empty.x', 'x.y'], {}],
    [
      'nested fields',
      ['address.city', 'address.geo.lat'],
      { address: { city: 'Berlin', geo: { lat: 1 } } },
    ],
    [
      'a nested field before its parent',
      ['address.city', 'address'],
      { address: doc.address },
    ],
    [
      'a nested field after its parent',
      ['address', 'address.city'],
      { address: doc.address },
    ],
    ['an escaped dot', ['a\\.b'], { 'a.b': 'dotted' }],
    ['an unescaped dot', ['a.b'], {}],
    [
      'array elements',
      ['tags.0', 'tags.1.id', 'tags.2', 'tags.length'],
      { tags: { 0: 'x', 1: { id: 'y' } } },
    ],
    ['1000 fields', Array(1000).fill('name'), { name: 'child' }],
    ['inherited properties', ['constructor', '__proto__', 'name.length'], {}],
  ])('handles %s', (_case, fields, expected) => {
    // as sent to the client
    const result = JSON.parse(JSON.stringify(fieldsProjection(fields)(doc)));
    expect(result).toEqual(expected);
  });

  it('does not change the doc', () => {
    const before = structuredClone(doc);
    fieldsProjection(['address', 'address.city', 'tags', 'tags.0'])(doc);
    expect(doc).toEqual(before);
  });

  it.each<[string, string, unknown]>([
    ['invalid_fields', 'a string', 'name'],
    ['invalid_fields', 'null', null],
    ['invalid_fields', 'an object', { name: true }],
    ['invalid_fields', 'more than 1000 fields', Array(1001).fill('name')],
    ['invalid_field', 'a number as field', ['name', 1]],
    ['invalid_field_name', 'an empty name', ['']],
    ['invalid_field_name', 'an empty path segment', ['address..city']],
  ])('rejects with %s: %s', (error, _case, fields) => {
    let thrown: unknown;
    try {
      fieldsProjection(fields);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(HttpException);
    expect((thrown as HttpException).getStatus()).toBe(400);
    expect((thrown as HttpException).getResponse()).toMatchObject({ error });
  });
});
