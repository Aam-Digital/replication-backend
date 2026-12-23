import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { EMPTY, of } from 'rxjs';
import { CouchdbService } from '../../../couchdb/couchdb.service';
import { PermissionService } from '../../../permissions/permission/permission.service';
import {
  DocumentRule,
  RulesService,
} from '../../../permissions/rules/rules.service';
import { UserInfo } from '../../session/user-auth.dto';
import { DocumentFilterService } from '../document-filter/document-filter.service';
import { BulkDocumentService } from './bulk-document.service';
import { AllDocsResponse } from './couchdb-dtos/all-docs.dto';
import {
  BulkDocsRequest,
  DatabaseDocument,
} from './couchdb-dtos/bulk-docs.dto';
import { BulkGetResponse } from './couchdb-dtos/bulk-get.dto';
import { AuditService } from '../../../audit/audit.service';
import { AttachmentCleanupService } from '../../../couchdb/attachment-cleanup.service';
import { ArrayItemMapper } from '../../../common/json-array-filter';

describe('BulkDocumentService', () => {
  let service: BulkDocumentService;
  let normalUser: UserInfo;
  let schoolDoc: DatabaseDocument;
  let childDoc: DatabaseDocument;
  let mockRulesService: RulesService;
  let mockCouchDBService: CouchdbService;
  let mockAuditService: { recordBulkWrite: jest.Mock };
  let mockAttachmentCleanupService: { cleanupForBulkWrite: jest.Mock };

  beforeEach(async () => {
    mockAuditService = { recordBulkWrite: jest.fn() };
    mockAttachmentCleanupService = { cleanupForBulkWrite: jest.fn() };
    mockRulesService = {
      getRulesForUser: () => [
        { action: 'update', subject: 'Child' },
        { action: 'read', subject: 'School' },
      ],
      permissionsChanged$: EMPTY,
    } as any;
    mockCouchDBService = {
      post: () => of({}),
    } as any;
    normalUser = new UserInfo('user-id', 'normalUser', ['user']);
    schoolDoc = getSchoolDoc();
    childDoc = getChildDoc();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BulkDocumentService,
        PermissionService,
        DocumentFilterService,
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: RulesService, useValue: mockRulesService },
        { provide: CouchdbService, useValue: mockCouchDBService },
        { provide: AuditService, useValue: mockAuditService },
        {
          provide: AttachmentCleanupService,
          useValue: mockAttachmentCleanupService,
        },
      ],
    }).compile();

    service = module.get<BulkDocumentService>(BulkDocumentService);
  });

  // The streaming endpoints filter responses via the reusable per-item
  // mappers; these helpers apply them to a whole buffered response so the
  // tests exercise the same logic the controllers run.
  async function mapAll<T>(mapper: ArrayItemMapper, items: T[]): Promise<T[]> {
    const mapped =
      typeof mapper === 'function'
        ? items.map(mapper)
        : await mapper.mapBatch(items);
    return mapped.filter((x) => x !== undefined) as T[];
  }
  const filterBulkGet = async (
    r: BulkGetResponse,
    u: UserInfo,
    db = 'app',
  ): Promise<BulkGetResponse> => ({
    results: await mapAll(service.bulkGetResultMapper(u, db), r.results),
  });
  const filterAllDocs = async (
    r: AllDocsResponse,
    u: UserInfo,
    db = 'app',
  ): Promise<AllDocsResponse> => ({
    ...r,
    rows: await mapAll(service.allDocsRowMapper(u, db), r.rows),
  });
  const filterFind = async (
    r: { docs: DatabaseDocument[]; bookmark?: string },
    u: UserInfo,
    db = 'app',
  ) => ({
    ...r,
    docs: await service.permittedFindDocs(u, db, r.docs),
  });

  /**
   * Answer `_all_docs` with `existing` as the state of `app` and `attachments` as
   * that of `app-attachments`, and `_bulk_docs` with `conflicts` for these ids.
   */
  function stubCouchdb({
    existing = [],
    attachments = [],
    conflicts = [],
  }: {
    existing?: DatabaseDocument[];
    attachments?: DatabaseDocument[];
    conflicts?: string[];
  } = {}) {
    jest
      .spyOn(mockCouchDBService, 'post')
      .mockImplementation((db, path, body: any) => {
        if (path !== '_all_docs') {
          return of(bulkDocsResponse(body, conflicts));
        }
        const docs = db === 'app-attachments' ? attachments : existing;
        return of(allDocsResponse(docs, body.keys));
      });
  }

  function bulkDocsCalls() {
    return jest
      .mocked(mockCouchDBService.post)
      .mock.calls.filter(([, path]) => path === '_bulk_docs');
  }

  function forwardedIds(): string[] {
    return bulkDocsCalls().flatMap(([, , body]) =>
      docIds(body as BulkDocsRequest),
    );
  }

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should filter out docs without read permissions in BulkGet', async () => {
    const bulkGetResponse = createBulkGetResponse(schoolDoc, childDoc);

    const result = await filterBulkGet(bulkGetResponse, normalUser);

    expect(result).toEqual(createBulkGetResponse(schoolDoc));
  });

  it('should filter out docs without read permissions in response', async () => {
    const result = await filterFind(
      {
        docs: [getSchoolDoc(), getChildDoc(), getReportDoc()],
        bookmark: '',
      },
      normalUser,
    );

    expect(result.docs.length).toBe(1);
    expect(result.docs[0]._id).toBe('School:1');
  });

  describe('deleted docs', () => {
    const tombstone = { _id: 'Child:1', _rev: '2-b', _deleted: true };

    // `normalUser` may read `School`, but not `Child`
    it.each<[string, DatabaseDocument, boolean]>([
      ['without content', tombstone, true],
      [
        'without content, with revs=true',
        { ...tombstone, _revisions: { start: 2, ids: ['b', 'a'] } },
        true,
      ],
      ['with content', { ...tombstone, name: 'child' }, false],
      [
        'with attachments',
        { ...tombstone, _attachments: { 'a.txt': { stub: true } } },
        false,
      ],
      [
        'with content the user may read',
        { ...tombstone, _id: 'School:1', name: 'school' },
        true,
      ],
    ])('%s', async (_case, doc, returned) => {
      const bulkGet = await filterBulkGet(
        createBulkGetResponse(doc),
        normalUser,
      );
      const allDocs = await filterAllDocs(
        createAllDocsResponse(doc),
        normalUser,
      );

      expect(bulkGet.results).toHaveLength(returned ? 1 : 0);
      expect(allDocs.rows).toHaveLength(returned ? 1 : 0);
    });
  });

  it('should filter out docs without read permissions in AllDocs', async () => {
    const allDocsResponse = createAllDocsResponse(schoolDoc, childDoc);
    jest
      .spyOn(mockRulesService, 'getRulesForUser')
      .mockReturnValue([{ action: 'manage', subject: 'Child' }]);

    const result = await filterAllDocs(allDocsResponse, normalUser);

    expect(result).toEqual(createAllDocsResponse(childDoc));
  });

  it('should pass through error rows (missing keys) in AllDocs without crashing', async () => {
    const allDocsResponse = createAllDocsResponse(schoolDoc);
    // CouchDB returns rows without an `id` for unknown keys
    const errorRow = { key: 'School:missing', error: 'not_found' } as any;
    allDocsResponse.rows.push(errorRow);

    const result = await filterAllDocs(allDocsResponse, normalUser);

    expect(result.rows).toContain(errorRow);
    expect(result.rows).toHaveLength(2);
  });

  it('should filter out _design/ docs in BulkGet', async () => {
    const designDoc: DatabaseDocument = {
      _id: '_design/some-view',
      _rev: 'rev1',
    };
    const bulkGetResponse = createBulkGetResponse(schoolDoc, designDoc);
    jest
      .spyOn(mockRulesService, 'getRulesForUser')
      .mockReturnValue([{ action: 'manage', subject: 'all' }]);

    const result = await filterBulkGet(bulkGetResponse, normalUser);

    expect(result.results.map((r) => r.id)).toEqual([schoolDoc._id]);
  });

  it('should filter out _design/ docs in AllDocs', async () => {
    const designDoc: DatabaseDocument = {
      _id: '_design/conflicts',
      _rev: 'rev1',
    };
    const allDocsResponse = createAllDocsResponse(schoolDoc, designDoc);
    jest
      .spyOn(mockRulesService, 'getRulesForUser')
      .mockReturnValue([{ action: 'manage', subject: 'all' }]);

    const result = await filterAllDocs(allDocsResponse, normalUser);

    expect(result.rows.map((r) => r.id)).toEqual([schoolDoc._id]);
  });

  it('should filter out _design/ docs in Find responses', async () => {
    const designDoc: DatabaseDocument = {
      _id: '_design/some-index',
      _rev: 'rev1',
    };
    jest
      .spyOn(mockRulesService, 'getRulesForUser')
      .mockReturnValue([{ action: 'manage', subject: 'all' }]);

    const result = await filterFind(
      { docs: [getSchoolDoc(), designDoc], bookmark: '' },
      normalUser,
    );

    expect(result.docs.map((d) => d._id)).toEqual([schoolDoc._id]);
  });

  describe('handleBulkDocs', () => {
    function forbidden(doc: DatabaseDocument) {
      return expect.objectContaining({
        id: doc._id,
        rev: doc._rev,
        error: 'forbidden',
      });
    }

    const deleted = (doc: DatabaseDocument) => ({ ...doc, _deleted: true });

    it.each<[string, any[], DatabaseDocument[], DatabaseDocument[]]>([
      [
        'create',
        [
          { action: 'create', subject: 'Child' },
          { action: ['read', 'update'], subject: 'School' },
        ],
        [],
        [getChildDoc(), getSchoolDoc()],
      ],
      [
        'update',
        [
          { action: 'update', subject: 'Child' },
          { action: 'read', subject: 'School' },
        ],
        [getChildDoc(), getSchoolDoc()],
        [getChildDoc(), getSchoolDoc()],
      ],
      [
        'delete',
        [
          { action: 'delete', subject: 'Child' },
          { action: ['read', 'update'], subject: 'School' },
        ],
        [getChildDoc(), getSchoolDoc()],
        [deleted(getChildDoc()), deleted(getSchoolDoc())],
      ],
    ])(
      'forwards only docs the user may %s',
      async (_action, rules, existing, docs) => {
        jest.spyOn(mockRulesService, 'getRulesForUser').mockReturnValue(rules);
        stubCouchdb({ existing });

        await service.handleBulkDocs(
          { new_edits: false, docs },
          normalUser,
          'app',
        );

        expect(forwardedIds()).toEqual(['Child:1']);
      },
    );

    it('checks update and delete permissions against the doc in the database', async () => {
      const privateSchool = { ...getSchoolDoc(), privateSchool: true };
      const publicSchool = {
        ...getSchoolDoc(),
        _id: 'School:2',
        privateSchool: false,
      };
      jest.spyOn(mockRulesService, 'getRulesForUser').mockReturnValue([
        {
          action: ['update', 'delete'],
          subject: 'School',
          conditions: { privateSchool: false }, // only public schools
        },
      ]);
      stubCouchdb({ existing: [privateSchool, publicSchool] });

      await service.handleBulkDocs(
        {
          new_edits: false,
          docs: [
            // the change itself would be permitted, the stored doc is not
            { ...privateSchool, privateSchool: false },
            // a deletion carries no fields to check
            { _id: publicSchool._id, _rev: publicSchool._rev, _deleted: true },
          ],
        },
        normalUser,
        'app',
      );

      expect(forwardedIds()).toEqual(['School:2']);
    });

    it('never forwards the deletion of a whole attachments doc, even with full permissions', async () => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'manage', subject: 'all' }]);
      const newChild = { ...getChildDoc(), _id: 'Child:2' };
      const withoutFiles = { ...getChildDoc(), _id: 'Child:3' };
      // entities in `app`, attachments docs in `app-attachments`
      stubCouchdb({
        existing: [childDoc, newChild, withoutFiles],
        attachments: [childDoc],
      });

      const response = await service.handleBulkDocs(
        {
          new_edits: true,
          docs: [deleted(childDoc), newChild, deleted(withoutFiles)],
        },
        normalUser,
        'app-attachments',
      );

      expect(forwardedIds()).toEqual(['Child:2']);
      expect(response[0]).toEqual(forbidden(childDoc));
      expect(response[2]).toEqual(forbidden(withoutFiles));
    });

    it.each<[string, boolean, DatabaseDocument]>([
      ['with _rev', true, getChildDoc()],
      ['without _rev', true, { _id: 'Child:1' }],
      ['with _revisions', true, { ...getChildDoc(), _rev: undefined }],
      ['replicated', false, getChildDoc()],
      ['replicated without _rev', false, { _id: 'Child:1' }],
    ])(
      'never forwards an overwrite of a whole attachments doc (%s)',
      async (_case, newEdits, doc) => {
        jest
          .spyOn(mockRulesService, 'getRulesForUser')
          .mockReturnValue([{ action: 'manage', subject: 'all' }]);
        const newChild = { ...getChildDoc(), _id: 'Child:2' };
        stubCouchdb({
          existing: [childDoc, newChild],
          attachments: [childDoc],
        });

        const response = await service.handleBulkDocs(
          { new_edits: newEdits, docs: [doc, newChild] },
          normalUser,
          'app-attachments',
        );

        expect(forwardedIds()).toEqual(['Child:2']);
        expect(response).toContainEqual(forbidden(doc));
      },
    );

    it('forwards an attachments doc that is created again after its deletion', async () => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'manage', subject: 'all' }]);
      stubCouchdb({ existing: [childDoc], attachments: [deleted(childDoc)] });

      await service.handleBulkDocs(
        { new_edits: true, docs: [{ _id: 'Child:1' }] },
        normalUser,
        'app-attachments',
      );

      expect(forwardedIds()).toEqual(['Child:1']);
    });

    it('rejects a percent-encoded db name, which CouchDB would decode to the attachments db', async () => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'manage', subject: 'all' }]);
      stubCouchdb({ existing: [childDoc] });

      await expect(
        service.handleBulkDocs(
          { new_edits: true, docs: [deleted(childDoc)] },
          normalUser,
          'app%2Dattachments',
        ),
      ).rejects.toThrow(BadRequestException);
      expect(mockCouchDBService.post).not.toHaveBeenCalled();
    });

    it.each<[string, unknown, string]>([
      ['an empty body', '', 'string, 0 characters'],
      ['null', null, 'null'],
      ['an array', [1, 2, 3], 'array'],
      ['an object without rows', {}, 'object'],
      ['rows that are not an array', { rows: 'x' }, 'object'],
      [
        'an error (without exposing its reason)',
        { error: 'timeout', reason: 'secret' },
        'object, error: timeout',
      ],
    ])(
      'fails without writing if the lookup of existing docs returns %s',
      async (_case, answer, summary) => {
        jest
          .spyOn(mockRulesService, 'getRulesForUser')
          .mockReturnValue([{ action: 'manage', subject: 'all' }]);
        jest.spyOn(mockCouchDBService, 'post').mockReturnValue(of(answer));

        await expect(
          service.handleBulkDocs(
            { new_edits: true, docs: [childDoc] },
            normalUser,
            'app',
          ),
        ).rejects.toMatchObject({
          status: 502,
          message: 'Lookup of existing docs returned no list of rows',
          cause: { message: `CouchDB sent ${summary}` },
        });
        expect(bulkDocsCalls()).toHaveLength(0);
      },
    );

    it('returns a result for every submitted doc in its original position', async () => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'create', subject: 'Child' }]);
      stubCouchdb();
      const designDoc = { _id: '_design/search_index' };

      const response = await service.handleBulkDocs(
        { new_edits: true, docs: [schoolDoc, childDoc, designDoc] },
        normalUser,
        'app',
      );

      expect(forwardedIds()).toEqual(['Child:1']);
      expect(response).toEqual([
        forbidden(schoolDoc),
        { ok: true, id: 'Child:1', rev: '2-new' },
        forbidden(designDoc),
      ]);
    });

    it('adds a forbidden result for denied docs to the failures of a replication write', async () => {
      const otherChild = { ...getChildDoc(), _id: 'Child:2' };
      const designDoc = { _id: '_design/search_index', _rev: '1-a' };
      stubCouchdb({
        existing: [childDoc, otherChild, schoolDoc],
        conflicts: ['Child:1'],
      });

      const response = await service.handleBulkDocs(
        {
          new_edits: false,
          docs: [childDoc, schoolDoc, designDoc, otherChild],
        },
        normalUser,
        'app',
      );

      // non-replicable docs are ignored like written ones: no result at all
      expect(forwardedIds()).toEqual(['Child:1', 'Child:2']);
      expect(response).toEqual([
        expect.objectContaining({ id: 'Child:1', error: 'conflict' }),
        forbidden(schoolDoc),
      ]);
    });

    it('does not call CouchDB when no doc may be written', async () => {
      stubCouchdb({ existing: [schoolDoc] });

      const response = await service.handleBulkDocs(
        { new_edits: true, docs: [schoolDoc] },
        normalUser,
        'app',
      );

      expect(response).toEqual([forbidden(schoolDoc)]);
      expect(bulkDocsCalls()).toHaveLength(0);
      expect(mockAuditService.recordBulkWrite).not.toHaveBeenCalled();
      expect(
        mockAttachmentCleanupService.cleanupForBulkWrite,
      ).not.toHaveBeenCalled();
    });

    it("audits and cleans up the forwarded docs against CouchDB's own response", async () => {
      const updatedChild = { ...getChildDoc(), _rev: '2-new' };
      stubCouchdb({ existing: [childDoc, schoolDoc] });

      const response = await service.handleBulkDocs(
        { new_edits: true, docs: [schoolDoc, updatedChild] },
        normalUser,
        'app',
      );

      const forwarded = { new_edits: true, docs: [updatedChild] };
      const couchdbResponse = [{ ok: true, id: 'Child:1', rev: '2-new' }];
      expect(response).toHaveLength(2);
      expect(mockAuditService.recordBulkWrite).toHaveBeenCalledWith(
        'app',
        forwarded,
        expect.any(Map),
        couchdbResponse,
        normalUser,
      );
      const existingDocs = mockAuditService.recordBulkWrite.mock.calls[0][2];
      expect(existingDocs.get('Child:1')).toEqual(childDoc);
      expect(
        mockAttachmentCleanupService.cleanupForBulkWrite,
      ).toHaveBeenCalledWith('app', forwarded, couchdbResponse);
    });
  });

  describe('on an attachments db', () => {
    const entities = [
      { _id: 'Child:1', _rev: '1-e', private: false },
      { _id: 'Child:2', _rev: '1-e', private: true },
    ];
    // Child:3 has no entity
    const attachments = ['Child:1', 'Child:2', 'Child:3'].map((_id) => ({
      _id,
      _rev: '1-a',
      _attachments: { photo: { stub: true } },
    }));
    const db = 'app-attachments';

    const endpoints: [string, () => Promise<string[]>][] = [
      [
        '_bulk_get',
        async () =>
          (
            await filterBulkGet(
              createBulkGetResponse(...attachments),
              normalUser,
              db,
            )
          ).results.map((r) => r.id),
      ],
      [
        '_all_docs',
        async () =>
          (
            await filterAllDocs(
              createAllDocsResponse(...attachments),
              normalUser,
              db,
            )
          ).rows.map((r) => r.id),
      ],
      [
        '_find',
        async () =>
          (await filterFind({ docs: attachments }, normalUser, db)).docs.map(
            (d) => d._id ?? '',
          ),
      ],
      [
        '_bulk_docs',
        async () => {
          const docs = attachments.map(({ _rev, ...doc }) => doc);
          await service.handleBulkDocs(
            { new_edits: true, docs },
            normalUser,
            db,
          );
          return forwardedIds();
        },
      ],
    ];

    const ruleSets: [string, DocumentRule[]][] = [
      [
        'an inverted rule on entity fields',
        [
          { action: 'manage', subject: 'Child' },
          {
            action: 'manage',
            subject: 'Child',
            inverted: true,
            conditions: { private: true },
          },
        ],
      ],
      [
        'a granting rule on entity fields',
        [
          {
            action: ['read', 'update'],
            subject: 'Child',
            conditions: { private: false },
          },
        ],
      ],
    ];

    it.each(
      endpoints.flatMap(([endpoint, permittedIds]) =>
        ruleSets.map(
          ([name, rules]) => [endpoint, name, rules, permittedIds] as const,
        ),
      ),
    )(
      '%s checks the entity against %s and denies docs without entity',
      async (_endpoint, _rules, rules, permittedIds) => {
        jest.spyOn(mockRulesService, 'getRulesForUser').mockReturnValue(rules);
        stubCouchdb({ existing: entities });

        expect(await permittedIds()).toEqual(['Child:1']);
      },
    );

    it('fetches the entities of a whole batch with a single request', async () => {
      stubCouchdb({ existing: entities });

      await filterAllDocs(
        createAllDocsResponse(...attachments),
        normalUser,
        db,
      );

      expect(mockCouchDBService.post).toHaveBeenCalledTimes(1);
      expect(mockCouchDBService.post).toHaveBeenCalledWith(
        'app',
        '_all_docs',
        { keys: ['Child:1', 'Child:2', 'Child:3'] },
        { include_docs: true },
      );
    });

    it('lists rows without docs (no include_docs) without looking up entities', async () => {
      stubCouchdb();
      const response = createAllDocsResponse(...attachments);
      response.rows.forEach((row) => delete row.doc);

      const result = await filterAllDocs(response, normalUser, db);

      expect(result.rows).toHaveLength(3);
      expect(mockCouchDBService.post).not.toHaveBeenCalled();
    });
  });

  function getSchoolDoc(): DatabaseDocument {
    return {
      _id: 'School:1',
      _rev: 'anotherRev',
      _revisions: { start: 1, ids: ['anotherRev'] },
      anotherProperty: 'anotherValue',
    };
  }

  function getChildDoc(): DatabaseDocument {
    return {
      _id: 'Child:1',
      _rev: 'someRev',
      _revisions: { start: 1, ids: ['someRev'] },
      someProperty: 'someValue',
    };
  }

  function getReportDoc(): DatabaseDocument {
    return {
      _id: 'Report:1',
      _rev: 'someRev',
      _revisions: { start: 1, ids: ['someRev'] },
      someProperty: 'someValue',
    };
  }

  function createBulkGetResponse(
    ...documents: DatabaseDocument[]
  ): BulkGetResponse {
    return {
      results: documents.map((doc) => ({
        id: doc._id!,
        docs: [{ ok: doc }],
      })),
    };
  }

  function createAllDocsResponse(
    ...documents: DatabaseDocument[]
  ): AllDocsResponse {
    return {
      total_rows: 10,
      offset: 0,
      rows: documents.map((doc) => ({
        id: doc._id!,
        key: 'key-' + doc._id,
        value: { rev: doc._rev! },
        doc: doc,
      })),
    };
  }
});

/** Answer `_all_docs` for `keys` (or all docs) like CouchDB, with `include_docs`. */
function allDocsResponse(
  docs: DatabaseDocument[],
  keys = docs.map((doc) => doc._id),
) {
  return {
    total_rows: docs.length,
    offset: 0,
    rows: keys.map((key) => {
      const doc = docs.find((d) => d._id === key);
      return doc
        ? {
            id: key,
            key,
            value: { rev: doc._rev, deleted: doc._deleted },
            doc: doc._deleted ? null : doc,
          }
        : { key, error: 'not_found' };
    }),
  };
}

/** Answer `_bulk_docs` like CouchDB, i.e. list only failures with `new_edits: false`. */
function bulkDocsResponse(request: BulkDocsRequest, conflicts: string[]) {
  const results = request.docs.map((doc) =>
    conflicts.includes(doc._id!)
      ? { id: doc._id, rev: doc._rev, error: 'conflict', reason: 'x' }
      : { ok: true, id: doc._id, rev: '2-new' },
  );
  return request.new_edits === false ? results.filter((r) => r.error) : results;
}

function docIds(request: BulkDocsRequest): string[] {
  return request.docs.map((d) => d._id!);
}
