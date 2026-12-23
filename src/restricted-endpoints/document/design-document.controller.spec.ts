import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { EMPTY, of, throwError } from 'rxjs';
import { Readable, Writable } from 'stream';
import { authGuardMockProviders } from '../../auth/auth-guard-mock.providers';
import { CouchdbService } from '../../couchdb/couchdb.service';
import {
  Action,
  detectDocumentType,
  createDocumentAbility,
  PermissionService,
} from '../../permissions/permission/permission.service';
import {
  DatabaseDocument,
  DocSuccess,
} from '../replication/bulk-document/couchdb-dtos/bulk-docs.dto';
import { UserInfo } from '../session/user-auth.dto';
import { DesignDocumentController } from './design-document.controller';

describe('DesignDocumentController', () => {
  let controller: DesignDocumentController;
  let mockCouchDBService: CouchdbService;
  let mockPermissionService: PermissionService;

  const requestingUser: UserInfo = new UserInfo('user-id', 'testUser', []);
  const databaseName = 'app';

  const designDoc = {
    _id: '_design/search_index',
    _rev: '1-abc',
    views: {
      by_name: {
        map: '(doc) => { emit(doc.name); }',
      },
    },
  };

  const SUCCESS_RESPONSE: DocSuccess = {
    ok: true,
    id: designDoc._id,
    rev: designDoc._rev,
  };

  const viewResult = {
    total_rows: 3,
    offset: 0,
    rows: [
      {
        id: 'Child:1',
        key: 'Alice',
        value: null,
        doc: { _id: 'Child:1', name: 'Alice' },
      },
      {
        id: 'Child:2',
        key: 'Bob',
        value: null,
        doc: { _id: 'Child:2', name: 'Bob' },
      },
      {
        id: 'Child:3',
        key: 'Charlie',
        value: null,
        doc: { _id: 'Child:3', name: 'Charlie', _deleted: true },
      },
    ],
  };

  /**
   * Express Response stand-in: a real Writable (so it works with
   * `source.pipe(res)`) capturing the streamed JSON body.
   */
  function createMockResponse() {
    const chunks: string[] = [];
    const res = new Writable({
      write(chunk, _enc, cb) {
        (res as any).headersSent = true;
        chunks.push(String(chunk));
        cb();
      },
    }) as any;
    res.headersSent = false;
    res.setHeader = jest.fn();
    res.flush = jest.fn();
    res.status = jest.fn(() => res);
    jest.spyOn(res, 'destroy');
    return { res, body: () => JSON.parse(chunks.join('')) };
  }

  function asStream(response: unknown): Readable {
    return Readable.from([JSON.stringify(response)]);
  }

  beforeEach(async () => {
    mockCouchDBService = {
      get: () => of({}),
      getStream: jest.fn(),
      post: jest.fn(),
      put: () => of({}),
    } as any;
    jest.spyOn(mockCouchDBService, 'get').mockReturnValue(of(designDoc));
    jest.spyOn(mockCouchDBService, 'put').mockReturnValue(of(SUCCESS_RESPONSE));

    // the real checks, with the ability each test sets via `getAbilityFor`
    mockPermissionService = new PermissionService(
      { getRulesForUser: () => [], permissionsChanged$: EMPTY } as any,
      mockCouchDBService,
    );

    const module: TestingModule = await Test.createTestingModule({
      controllers: [DesignDocumentController],
      providers: [
        ...authGuardMockProviders,
        { provide: CouchdbService, useValue: mockCouchDBService },
        { provide: PermissionService, useValue: mockPermissionService },
      ],
    }).compile();

    controller = module.get<DesignDocumentController>(DesignDocumentController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('getDesignDoc', () => {
    it('should fetch the design document from CouchDB', () => {
      controller.getDesignDoc(databaseName, 'search_index', requestingUser);

      expect(mockCouchDBService.get).toHaveBeenCalledWith(
        databaseName,
        '_design/search_index',
        undefined,
      );
    });
  });

  describe('putDesignDoc', () => {
    const adminAbility = createDocumentAbility(
      [{ action: 'manage', subject: '_design' }],
      { detectSubjectType: detectDocumentType },
    );

    it('should create a design document in CouchDB', async () => {
      mockPermissionService.getAbilityFor = jest.fn(() => adminAbility);

      const result = await controller.putDesignDoc(
        databaseName,
        'search_index',
        { ...designDoc },
        requestingUser,
      );

      expect(result).toBe(SUCCESS_RESPONSE);
      expect(mockCouchDBService.put).toHaveBeenCalledWith(
        databaseName,
        expect.objectContaining({ _id: '_design/search_index' }),
      );
    });

    it('should set the _id from the URL path', async () => {
      mockPermissionService.getAbilityFor = jest.fn(() => adminAbility);
      const docWithoutId = { views: designDoc.views } as any;

      await controller.putDesignDoc(
        databaseName,
        'my_view',
        docWithoutId,
        requestingUser,
      );

      expect(mockCouchDBService.put).toHaveBeenCalledWith(
        databaseName,
        expect.objectContaining({ _id: '_design/my_view' }),
      );
    });

    it('should reject if user lacks manage permission on _design', async () => {
      const readOnlyAbility = createDocumentAbility(
        [{ action: 'read', subject: 'all' }],
        { detectSubjectType: detectDocumentType },
      );
      mockPermissionService.getAbilityFor = jest.fn(() => readOnlyAbility);

      await expect(
        controller.putDesignDoc(
          databaseName,
          'search_index',
          { ...designDoc },
          requestingUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it.each<[string, Action, Partial<DatabaseDocument>, boolean]>([
      ['refuse a deletion', 'delete', { _rev: '1-a', _deleted: true }, false],
      ['allow an update', 'delete', { _rev: '1-a' }, true],
      ['refuse a creation', 'create', {}, false],
      ['allow an update', 'create', { _rev: '1-a' }, true],
    ])(
      'should %s for a role that may manage all but not %s',
      async (_, deniedAction, body, allowed) => {
        const ability = createDocumentAbility(
          [
            { action: 'manage', subject: 'all' },
            { action: deniedAction, subject: 'all', inverted: true },
          ],
          { detectSubjectType: detectDocumentType },
        );
        mockPermissionService.getAbilityFor = jest.fn(() => ability);

        const result = controller.putDesignDoc(
          databaseName,
          'search_index',
          { ...body },
          requestingUser,
        );

        if (allowed) {
          await expect(result).resolves.toBe(SUCCESS_RESPONSE);
        } else {
          await expect(result).rejects.toThrow(ForbiddenException);
          expect(mockCouchDBService.put).not.toHaveBeenCalled();
        }
      },
    );
  });

  describe('queryView (unbounded, no limit given)', () => {
    it.each([
      { key: '"Alice"' },
      { limit: '2', skip: '1' },
      { include_docs: 'true', limit: '2' },
      { reduce: 'true', group: 'true' },
    ])(
      'should proxy %j unmodified for a user who may read everything',
      async (queryParams) => {
        mockPermissionService.getAbilityFor = jest.fn(() =>
          createDocumentAbility([{ action: 'manage', subject: 'all' }]),
        );
        jest
          .spyOn(mockCouchDBService, 'getStream')
          .mockResolvedValue(asStream(viewResult));
        const { res, body } = createMockResponse();

        await controller.queryView(
          databaseName,
          'search_index',
          'by_name',
          requestingUser,
          queryParams,
          res,
        );

        expect(mockCouchDBService.getStream).toHaveBeenCalledWith(
          databaseName,
          ['_design/search_index', '_view', 'by_name'],
          queryParams,
        );
        expect(body()).toEqual(viewResult);
      },
    );

    it('should filter rows based on user permissions when include_docs is true', async () => {
      const ability = createDocumentAbility(
        [{ action: 'read', subject: 'Child', conditions: { _id: 'Child:1' } }],
        { detectSubjectType: detectDocumentType },
      );
      mockPermissionService.getAbilityFor = jest.fn(() => ability);
      jest
        .spyOn(mockCouchDBService, 'getStream')
        .mockResolvedValue(asStream(viewResult));
      const { res, body } = createMockResponse();

      await controller.queryView(
        databaseName,
        'search_index',
        'by_name',
        requestingUser,
        { include_docs: 'true' },
        res,
      );

      // Child:1 is readable, Child:2 and Child:3 is not
      const result = body();
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].id).toBe('Child:1');
    });

    it('should fall back to a single unmodified call when limit is malformed', async () => {
      const ability = createDocumentAbility(
        [{ action: 'read', subject: 'Child', conditions: { _id: 'Child:1' } }],
        { detectSubjectType: detectDocumentType },
      );
      mockPermissionService.getAbilityFor = jest.fn(() => ability);
      jest
        .spyOn(mockCouchDBService, 'getStream')
        .mockResolvedValue(asStream(viewResult));
      const { res, body } = createMockResponse();

      await controller.queryView(
        databaseName,
        'search_index',
        'by_name',
        requestingUser,
        { limit: 'not-a-number', include_docs: 'true' },
        res,
      );

      expect(mockCouchDBService.getStream).toHaveBeenCalledTimes(1);
      // include_docs filtering still applies to the streamed result
      // (Child:1 readable, Child:2 and Child:3 denied)
      expect(body().rows).toHaveLength(1);
    });

    it('should treat limit=0 as no limit (below the minimum of 1) and fall back to a single unmodified call', async () => {
      const ability = createDocumentAbility(
        [{ action: 'read', subject: 'Child', conditions: { _id: 'Child:1' } }],
        { detectSubjectType: detectDocumentType },
      );
      mockPermissionService.getAbilityFor = jest.fn(() => ability);
      jest
        .spyOn(mockCouchDBService, 'getStream')
        .mockResolvedValue(asStream(viewResult));
      const { res, body } = createMockResponse();

      await controller.queryView(
        databaseName,
        'search_index',
        'by_name',
        requestingUser,
        { limit: '0', include_docs: 'true' },
        res,
      );

      // limit=0 fails the positive-limit check, so the pagination loop is
      // never entered; the value is forwarded to CouchDB unmodified
      expect(mockCouchDBService.getStream).toHaveBeenCalledTimes(1);
      expect(mockCouchDBService.getStream).toHaveBeenCalledWith(
        databaseName,
        ['_design/search_index', '_view', 'by_name'],
        { limit: '0', include_docs: 'true' },
      );
      // include_docs filtering still applies to the streamed result
      // (Child:1 readable, Child:2 and Child:3 denied)
      expect(body().rows).toHaveLength(1);
    });

    it('should rethrow CouchDB errors that occur before streaming starts', async () => {
      jest
        .spyOn(mockCouchDBService, 'getStream')
        .mockRejectedValue(new NotFoundException('missing'));
      const { res } = createMockResponse();

      await expect(
        controller.queryView(
          databaseName,
          'search_index',
          'unknown_view',
          requestingUser,
          {},
          res,
        ),
      ).rejects.toThrow(NotFoundException);
      expect(res.headersSent).toBe(false);
    });
  });

  describe('queryView (paginated, limit + include_docs=true)', () => {
    const ability = createDocumentAbility(
      [
        {
          action: 'read',
          subject: 'Child',
          conditions: { readable: true },
        },
      ],
      { detectSubjectType: detectDocumentType },
    );

    function row(id: string, readable: boolean) {
      return { id, key: id, value: null, doc: { _id: id, readable } };
    }

    beforeEach(() => {
      mockPermissionService.getAbilityFor = jest.fn(() => ability);
    });

    it('passes offset through unmodified when nothing gets filtered', async () => {
      // simulate a non-trivial CouchDB-reported offset (e.g. from a startkey
      // seek) to prove we don't recompute it as `skip` ourselves
      jest.spyOn(mockCouchDBService, 'get').mockReturnValue(
        of({
          total_rows: 100,
          offset: 47,
          rows: [row('Child:1', true), row('Child:2', true)],
        }),
      );
      const { res, body } = createMockResponse();

      await controller.queryView(
        databaseName,
        'search_index',
        'by_name',
        requestingUser,
        { limit: '30', skip: '5', include_docs: 'true' },
        res,
      );

      expect(mockCouchDBService.get).toHaveBeenCalledWith(
        databaseName,
        ['_design/search_index', '_view', 'by_name'],
        { include_docs: 'true', skip: 5, limit: 150 }, // remaining(30) * INTERNAL_LIMIT_MULTIPLIER(5)
      );
      const result = body();
      expect(result.rows.map((r: any) => r.id)).toEqual(['Child:1', 'Child:2']);
      expect(result.total_rows).toBe(100);
      expect(result.offset).toBe(47); // == firstBatchOffset + 2 - 2
    });

    it('skips over denied rows within a single internal batch and advances offset accordingly', async () => {
      jest.spyOn(mockCouchDBService, 'get').mockReturnValue(
        of({
          total_rows: 10,
          offset: 0,
          rows: [
            row('Child:1', true),
            row('Child:2', false),
            row('Child:3', true),
            row('Child:4', false),
          ],
        }),
      );
      const { res, body } = createMockResponse();

      await controller.queryView(
        databaseName,
        'search_index',
        'by_name',
        requestingUser,
        { limit: '2', include_docs: 'true' },
        res,
      );

      // internal limit = MIN_INTERNAL_LIMIT(100), single call at skip=0
      expect(mockCouchDBService.get).toHaveBeenCalledTimes(1);
      expect(mockCouchDBService.get).toHaveBeenCalledWith(
        databaseName,
        ['_design/search_index', '_view', 'by_name'],
        { include_docs: 'true', skip: 0, limit: 100 },
      );
      const result = body();
      expect(result.rows.map((r: any) => r.id)).toEqual(['Child:1', 'Child:3']);
      // raw rows examined = 3 (index of Child:1 + 1), permitted returned = 2
      // offset = firstBatchOffset(0) + 3 - 2 = 1
      expect(result.offset).toBe(1);
    });

    it('issues a follow-up internal request when a whole batch is denied', async () => {
      const deniedBatch = {
        total_rows: 102,
        offset: 0,
        rows: Array.from({ length: 100 }, (_, i) => row(`Child:${i}`, false)),
      };
      const permittedBatch = {
        total_rows: 102,
        offset: 100,
        rows: [row('Child:100', true), row('Child:101', true)],
      };
      jest
        .spyOn(mockCouchDBService, 'get')
        .mockReturnValueOnce(of(deniedBatch))
        .mockReturnValueOnce(of(permittedBatch));
      const { res, body } = createMockResponse();

      await controller.queryView(
        databaseName,
        'search_index',
        'by_name',
        requestingUser,
        { limit: '2', include_docs: 'true' },
        res,
      );

      expect(mockCouchDBService.get).toHaveBeenCalledTimes(2);
      expect(mockCouchDBService.get).toHaveBeenNthCalledWith(
        1,
        databaseName,
        ['_design/search_index', '_view', 'by_name'],
        { include_docs: 'true', skip: 0, limit: 100 },
      );
      expect(mockCouchDBService.get).toHaveBeenNthCalledWith(
        2,
        databaseName,
        ['_design/search_index', '_view', 'by_name'],
        { include_docs: 'true', skip: 100, limit: 100 },
      );
      const result = body();
      expect(result.rows.map((r: any) => r.id)).toEqual([
        'Child:100',
        'Child:101',
      ]);
      // raw examined = 100 (denied batch) + 2 (permitted batch) = 102
      // offset = firstBatchOffset(0) + 102 - 2 = 100
      expect(result.offset).toBe(100);
    });

    it.each([
      [0, []],
      [3, ['Child:500']],
    ])(
      'needs few requests for limit=1 with 500 denied rows before %d permitted ones',
      async (permittedCount, expectedIds) => {
        const rows = Array.from({ length: 500 + permittedCount }, (_, i) =>
          row(`Child:${i}`, i >= 500),
        );
        jest
          .spyOn(mockCouchDBService, 'get')
          .mockImplementation((_db, _path, { skip, limit }: any) =>
            of({
              total_rows: rows.length,
              offset: skip,
              rows: rows.slice(skip, skip + limit),
            } as any),
          );
        const { res, body } = createMockResponse();

        await controller.queryView(
          databaseName,
          'search_index',
          'by_name',
          requestingUser,
          { limit: '1', include_docs: 'true' },
          res,
        );

        // 5 batches of denied rows and the one after them
        expect(mockCouchDBService.get).toHaveBeenCalledTimes(6);
        const result = body();
        expect(result.rows.map((r: any) => r.id)).toEqual(expectedIds);
        expect(result.offset).toBe(500);
      },
    );

    it('stops and returns fewer rows than limit when the view is exhausted', async () => {
      jest.spyOn(mockCouchDBService, 'get').mockReturnValue(
        of({
          total_rows: 1,
          offset: 0,
          rows: [row('Child:OnlyOne', true)],
        }),
      );
      const { res, body } = createMockResponse();

      await controller.queryView(
        databaseName,
        'search_index',
        'by_name',
        requestingUser,
        { limit: '5', include_docs: 'true' },
        res,
      );

      // CouchDB returned 1 row < internal limit(100) -> exhausted after one call
      expect(mockCouchDBService.get).toHaveBeenCalledTimes(1);
      const result = body();
      expect(result.rows.map((r: any) => r.id)).toEqual(['Child:OnlyOne']);
      expect(result.offset).toBe(0);
    });
  });

  describe('queryView row permissions', () => {
    const docs: Record<string, any> = Object.fromEntries(
      [
        { _id: 'Child:1', readable: true },
        { _id: 'Child:2', readable: false },
        { _id: 'Child:3', readable: true },
      ].map((doc) => [doc._id, doc]),
    );

    beforeEach(() => {
      mockPermissionService.getAbilityFor = jest.fn(() =>
        createDocumentAbility(
          [
            {
              action: 'read',
              subject: 'Child',
              conditions: { readable: true },
            },
          ],
          { detectSubjectType: detectDocumentType },
        ),
      );
      jest
        .spyOn(mockCouchDBService, 'post')
        .mockImplementation((_db, _path, body: any) =>
          of({
            rows: body.keys.map(allDocsRow),
          } as any),
        );
    });

    const allDocsRow = (key: string) =>
      docs[key]
        ? { id: key, key, doc: docs[key] }
        : { key, error: 'not_found' };

    const viewRow = (id: string) => ({
      id,
      key: id,
      value: null,
      doc: docs[id],
    });

    function rejectQueryWith(error: Error) {
      jest.spyOn(mockCouchDBService, 'getStream').mockRejectedValue(error);
      jest
        .spyOn(mockCouchDBService, 'get')
        .mockReturnValue(throwError(() => error));
    }

    async function query(rows: unknown[], queryParams: object) {
      const response = { total_rows: rows.length, offset: 0, rows };
      jest
        .spyOn(mockCouchDBService, 'getStream')
        .mockResolvedValue(asStream(response));
      jest.spyOn(mockCouchDBService, 'get').mockReturnValue(of(response));
      const { res, body } = createMockResponse();
      await controller.queryView(
        databaseName,
        'search_index',
        'by_name',
        requestingUser,
        queryParams as any,
        res,
      );
      return body().rows;
    }

    describe.each([
      ['unbounded', {}],
      ['paginated', { limit: '10' }],
    ])('%s', (_variant, page) => {
      it.each([
        [undefined, false],
        ['false', false],
        ['true', true],
        ['TRUE', true],
        [['false', 'True'], true],
        [['true', 'false'], false],
      ])(
        'returns only rows of readable docs for include_docs=%j (with docs: %s)',
        async (include_docs, withDocs) => {
          const rows = ['Child:1', 'Child:2'].map(viewRow);
          const params = include_docs === undefined ? {} : { include_docs };

          expect(await query(rows, { ...page, ...params })).toEqual([
            {
              id: 'Child:1',
              key: 'Child:1',
              value: null,
              ...(withDocs ? { doc: docs['Child:1'] } : {}),
            },
          ]);
          // no lookup besides the docs CouchDB returned with the rows
          expect(mockCouchDBService.post).not.toHaveBeenCalled();
        },
      );

      it.each([
        [{ attachments: 'true' }, undefined],
        [{ attachments: 'true', include_docs: 'true' }, 'true'],
      ])(
        'loads files only for docs it returns (%j)',
        async (params, attachments) => {
          await query([viewRow('Child:1')], { ...page, ...params });

          const [[, , sentParams]] = [
            ...jest.mocked(mockCouchDBService.get).mock.calls,
            ...jest.mocked(mockCouchDBService.getStream).mock.calls,
          ];
          expect(sentParams).toMatchObject({ include_docs: 'true' });
          expect(sentParams?.attachments).toBe(attachments);
        },
      );

      it.each<[string, object, boolean, boolean]>([
        // description, row, returned without docs, returned with docs
        [
          'another readable doc',
          { id: 'Child:1', value: { _id: 'Child:3' }, doc: docs['Child:3'] },
          true,
          true,
        ],
        [
          'another doc that is not readable',
          { id: 'Child:1', value: { _id: 'Child:2' }, doc: docs['Child:2'] },
          true,
          false,
        ],
        [
          'a readable doc, but belonging to one that is not',
          { id: 'Child:2', value: { _id: 'Child:1' }, doc: docs['Child:1'] },
          false,
          false,
        ],
        [
          'a readable older revision of a doc that is not',
          {
            id: 'Child:2',
            value: { _rev: '1-a' },
            doc: { _id: 'Child:2', readable: true },
          },
          false,
          false,
        ],
        [
          'a missing doc',
          { id: 'Child:1', value: { _id: 'Child:9' }, doc: null },
          true,
          false,
        ],
        [
          'no doc, belonging to a doc that does not exist anymore',
          { id: 'Child:9', value: null, doc: null },
          false,
          false,
        ],
        ['no doc id', { key: null, value: 3 }, false, false],
      ])(
        'checks both docs of a row with %s',
        async (_description, row, withoutDocs, withDocs) => {
          expect(await query([row], page)).toHaveLength(withoutDocs ? 1 : 0);
          expect(
            await query([row], { ...page, include_docs: 'true' }),
          ).toHaveLength(withDocs ? 1 : 0);
        },
      );

      it.each([
        ['`include_docs` is invalid for reduce', ForbiddenException],
        ['Invalid use of grouping on a map view.', BadRequestException],
      ])('answers the CouchDB error "%s"', async (reason, expected) => {
        rejectQueryWith(
          new BadRequestException({ error: 'query_parse_error', reason }),
        );
        const { res } = createMockResponse();

        await expect(
          controller.queryView(
            databaseName,
            'search_index',
            'by_name',
            requestingUser,
            page,
            res,
          ),
        ).rejects.toThrow(expected);
        expect(res.headersSent).toBe(false);
      });
    });
  });

  describe('queryView on an attachments db', () => {
    const view = {
      total_rows: 3,
      offset: 0,
      rows: ['Child:1', 'Child:2', 'Child:3'].map((id) => ({
        id,
        key: id,
        value: null,
        doc: { _id: id, _attachments: { photo: { stub: true } } },
      })),
    };

    beforeEach(() => {
      mockPermissionService.getAbilityFor = jest.fn(() =>
        createDocumentAbility(
          [
            { action: 'read', subject: 'Child' },
            {
              action: 'read',
              subject: 'Child',
              inverted: true,
              conditions: { private: true },
            },
          ],
          { detectSubjectType: detectDocumentType },
        ),
      );
      // Child:3 has no entity
      jest.spyOn(mockCouchDBService, 'post').mockReturnValue(
        of({
          rows: [
            { id: 'Child:1', doc: { _id: 'Child:1', private: false } },
            { id: 'Child:2', doc: { _id: 'Child:2', private: true } },
            { key: 'Child:3', error: 'not_found' },
          ],
        }),
      );
      jest
        .spyOn(mockCouchDBService, 'getStream')
        .mockResolvedValue(asStream(view));
      jest.spyOn(mockCouchDBService, 'get').mockReturnValue(of(view));
    });

    it.each([
      ['unbounded', { include_docs: 'true' }],
      ['paginated', { include_docs: 'true', limit: '10' }],
    ])(
      'checks the rules on the entities (%s)',
      async (_variant, queryParams) => {
        const { res, body } = createMockResponse();

        await controller.queryView(
          'app-attachments',
          'search_index',
          'by_name',
          requestingUser,
          queryParams,
          res,
        );

        expect(body().rows.map((r: { id: string }) => r.id)).toEqual([
          'Child:1',
        ]);
        expect(mockCouchDBService.post).toHaveBeenCalledWith(
          'app',
          '_all_docs',
          { keys: ['Child:1', 'Child:2', 'Child:3'] },
          { include_docs: true },
        );
      },
    );
  });
});
