import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Action, PermissionService } from './permission.service';
import { DocumentRule, RulesService } from '../rules/rules.service';
import { UserInfo } from '../../restricted-endpoints/session/user-auth.dto';
import { DatabaseDocument } from '../../restricted-endpoints/replication/bulk-document/couchdb-dtos/bulk-docs.dto';
import { CouchdbService } from '../../couchdb/couchdb.service';
import { of, Subject } from 'rxjs';

/** an `_all_docs` row for `key` (with `include_docs`), as CouchDB answers with `entities` */
function allDocsRowFrom(entities: DatabaseDocument[]) {
  return (key: string) => {
    const doc = entities.find((e) => e._id === key);
    return doc ? { id: key, key, doc } : { key, error: 'not_found' };
  };
}

describe('PermissionService', () => {
  let service: PermissionService;
  let mockRulesService: RulesService;
  let mockCouchDBService: CouchdbService;
  let permissionsChanged: Subject<void>;
  let normalUser: UserInfo;

  beforeEach(async () => {
    permissionsChanged = new Subject<void>();
    mockRulesService = {
      getRulesForUser: () => undefined,
      permissionsChanged$: permissionsChanged.asObservable(),
    } as any;
    mockCouchDBService = {
      post: () => of({ rows: [] }),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PermissionService,
        { provide: RulesService, useValue: mockRulesService },
        { provide: CouchdbService, useValue: mockCouchDBService },
      ],
    }).compile();

    service = module.get<PermissionService>(PermissionService);

    normalUser = new UserInfo('user-id', 'normalUser', ['user_app']);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should create a ability with the received rules', () => {
    const rules: DocumentRule[] = [
      { action: 'create', subject: 'Aser' },
      { action: 'manage', subject: 'Note', inverted: true },
    ];
    jest.spyOn(mockRulesService, 'getRulesForUser').mockReturnValue(rules);

    const ability = service.getAbilityFor(normalUser);

    // the rules are validated before being handed to CASL, so this is a new
    // array carrying the same rules rather than the caller's array itself
    expect(ability.rules).toEqual(rules);
  });

  it('should return ability that allows to create Aser objects if user has permissions', () => {
    jest
      .spyOn(mockRulesService, 'getRulesForUser')
      .mockReturnValue([{ action: 'create', subject: 'Aser' }]);

    const ability = service.getAbilityFor(normalUser);

    const aserDoc: DatabaseDocument = { _id: 'Aser:someId', _rev: 'someRev' };
    expect(ability.can('create', aserDoc)).toBe(true);
  });

  it('should return ability that rejects creation of Aser objects if user does not have enough permissions', () => {
    jest
      .spyOn(mockRulesService, 'getRulesForUser')
      .mockReturnValue([{ action: 'read', subject: 'Aser' }]);

    const ability = service.getAbilityFor(normalUser);

    const aserDoc: DatabaseDocument = {
      _id: 'Aser:anotherDoc',
      _rev: 'anotherRev',
    };
    expect(ability.cannot('create', aserDoc)).toBe(true);
  });

  it('should return ability that allows to read Aser and edit Child objects if user has permissions that allow it', () => {
    jest.spyOn(mockRulesService, 'getRulesForUser').mockReturnValue([
      { action: 'manage', subject: 'Child' },
      { action: 'read', subject: 'Aser' },
    ]);

    const ability = service.getAbilityFor(normalUser);

    const aserDoc: DatabaseDocument = { _id: 'Aser:someAser', _rev: 'AserRev' };
    expect(ability.can('read', aserDoc)).toBe(true);

    const childDoc: DatabaseDocument = {
      _id: 'Child:someChild',
      _rev: 'ChildRev',
    };
    expect(ability.can('update', childDoc)).toBe(true);
    expect(ability.can('read', childDoc)).toBe(true);
  });

  it('should confirm isAllowedTo to read a document if the user has the right permissions', async () => {
    jest
      .spyOn(mockRulesService, 'getRulesForUser')
      .mockReturnValue([{ action: 'read', subject: 'Aser' }]);

    const aserDoc: DatabaseDocument = { _id: 'Aser:someId', _rev: 'someRev' };

    const result = await service.isAllowedTo('read', aserDoc, normalUser, 'db');
    expect(result).toBe(true);
  });

  it('should deny isAllowedTo to read a document if the user has wrong permissions', async () => {
    jest
      .spyOn(mockRulesService, 'getRulesForUser')
      .mockReturnValue([{ action: 'read', subject: 'Child' }]);

    const aserDoc: DatabaseDocument = { _id: 'Aser:someId', _rev: 'someRev' };

    const result = await service.isAllowedTo('read', aserDoc, normalUser, 'db');
    expect(result).toBe(false);
  });

  it('should refuse to decide for a database name CouchDB would decode differently', async () => {
    jest
      .spyOn(mockRulesService, 'getRulesForUser')
      .mockReturnValue([{ action: 'read', subject: 'Aser' }]);
    jest.spyOn(mockCouchDBService, 'post');

    await expect(
      service.isAllowedTo(
        'read',
        { _id: 'Aser:someId' },
        normalUser,
        'app%2Dattachments',
      ),
    ).rejects.toThrow(BadRequestException);
    expect(mockCouchDBService.post).not.toHaveBeenCalled();
  });

  describe('on an attachments db', () => {
    const attachmentsDoc = (_id: string) => ({ _id, _rev: '1-a' });

    /** `<db>/_all_docs` answers with `entities`, like CouchDB for `keys` with `include_docs`. */
    function stubEntities(...entities: DatabaseDocument[]) {
      jest
        .spyOn(mockCouchDBService, 'post')
        .mockImplementation((_db, _path, body: any) =>
          of({ rows: body.keys.map(allDocsRowFrom(entities)) }),
        );
    }

    it.each([
      ['app-attachments', 'app'],
      ['notes-attachments', 'notes'],
    ])(
      'should check the rules for %s on the entity from %s',
      async (attachmentsDb, entityDb) => {
        jest
          .spyOn(mockRulesService, 'getRulesForUser')
          .mockReturnValue([
            { action: 'read', subject: 'Aser', conditions: { x: true } },
          ]);
        stubEntities({ _id: 'Aser:1', x: true }, { _id: 'Aser:2', x: false });

        const can = await service.checkerFor(normalUser, attachmentsDb, [
          attachmentsDoc('Aser:1'),
          attachmentsDoc('Aser:2'),
        ]);

        expect(can('read', attachmentsDoc('Aser:1'))).toBe(true);
        expect(can('read', attachmentsDoc('Aser:2'))).toBe(false);
        expect(mockCouchDBService.post).toHaveBeenCalledTimes(1);
        expect(mockCouchDBService.post).toHaveBeenCalledWith(
          entityDb,
          '_all_docs',
          { keys: ['Aser:1', 'Aser:2'] },
          { include_docs: true },
        );
      },
    );

    it.each<[Action, Action, boolean]>([
      ['create', 'update', true],
      ['update', 'create', true],
      ['delete', 'update', true],
      ['delete', 'delete', false],
      ['read', 'update', false],
    ])(
      'should decide %s with %s permission for the entity: %s',
      async (action, permittedAction, expected) => {
        jest
          .spyOn(mockRulesService, 'getRulesForUser')
          .mockReturnValue([{ action: permittedAction, subject: 'Aser' }]);
        stubEntities({ _id: 'Aser:1' });

        expect(
          await service.isAllowedTo(
            action,
            attachmentsDoc('Aser:1'),
            normalUser,
            'app-attachments',
          ),
        ).toBe(expected);
      },
    );

    it('should deny docs whose entity does not exist', async () => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'manage', subject: 'all' }]);
      stubEntities();

      expect(
        await service.isAllowedTo(
          'read',
          attachmentsDoc('Aser:1'),
          normalUser,
          'app-attachments',
        ),
      ).toBe(false);
    });

    it('should map streamed items in batches with one lookup each', async () => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'read', subject: 'Aser' }]);
      stubEntities({ _id: 'Aser:1' });

      const mapper = service.streamMapper(
        normalUser,
        'app-attachments',
        (doc: DatabaseDocument) => [doc],
        (doc, can) => can('read', doc),
      );

      if (typeof mapper === 'function') {
        throw new Error('expected a batch mapper');
      }
      expect(mapper.batchSize).toBe(PermissionService.ENTITY_LOOKUP_BATCH_SIZE);
      expect(
        await mapper.mapBatch([
          attachmentsDoc('Aser:1'),
          attachmentsDoc('Aser:2'),
        ]),
      ).toEqual([true, false]);
      expect(mockCouchDBService.post).toHaveBeenCalledTimes(1);
    });

    it('should map streamed items of other dbs synchronously, without lookups', () => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'read', subject: 'Aser' }]);
      jest.spyOn(mockCouchDBService, 'post');

      const mapper = service.streamMapper(
        normalUser,
        'app',
        (doc: DatabaseDocument) => [doc],
        (doc, can) => can('read', doc),
      );

      expect(typeof mapper).toBe('function');
      const mapItem = mapper as (item: unknown) => unknown;
      expect(mapItem({ _id: 'Aser:1' })).toBe(true);
      expect(mapItem({ _id: 'Child:1' })).toBe(false);
      expect(mockCouchDBService.post).not.toHaveBeenCalled();
    });
  });

  describe('on design documents', () => {
    const designDoc = { _id: '_design/search', _rev: '1-a' };
    const rules: Record<string, DocumentRule[]> = {
      'write on all': [
        { action: ['read', 'create', 'update', 'delete'], subject: 'all' },
      ],
      'manage on _design': [{ action: 'manage', subject: '_design' }],
      'manage but not delete on all': [
        { action: 'manage', subject: 'all' },
        { action: 'delete', subject: 'all', inverted: true },
      ],
    };

    describe.each(['app', 'app-attachments'])('in %s', (db) => {
      it.each<[Action, string, boolean]>([
        ['create', 'write on all', false],
        ['update', 'write on all', false],
        ['delete', 'write on all', false],
        ['read', 'write on all', true],
        ['create', 'manage on _design', true],
        ['update', 'manage on _design', true],
        ['delete', 'manage on _design', true],
        ['read', 'manage on _design', false],
        ['update', 'manage but not delete on all', true],
        ['delete', 'manage but not delete on all', false],
      ])(
        'should decide %s with permission to %s: %s',
        async (action, permission, expected) => {
          jest
            .spyOn(mockRulesService, 'getRulesForUser')
            .mockReturnValue(rules[permission]);
          jest
            .spyOn(mockCouchDBService, 'post')
            .mockReturnValue(
              of({ rows: [allDocsRowFrom([designDoc])(designDoc._id)] }),
            );

          expect(
            await service.isAllowedTo(action, designDoc, normalUser, db),
          ).toBe(expected);
        },
      );
    });

    it('should allow writes in an attachments db without a doc of that id in the entity db', async () => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue(rules['manage on _design']);

      expect(
        await service.isAllowedTo(
          'create',
          designDoc,
          normalUser,
          'app-attachments',
        ),
      ).toBe(true);
    });
  });

  describe('on the audit log', () => {
    const auditRecord = { _id: 'AuditRecord:Child:1:2026-01-01:1-a' };
    const index = { _id: '_design/index', views: {} };
    const validation = { ...index, validate_doc_update: 'function () {}' };

    beforeEach(() => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'manage', subject: 'all' }]);
      jest
        .spyOn(mockCouchDBService, 'post')
        .mockImplementation((_db, _path, body: any) =>
          of({
            rows: body.keys.map((id: string) => ({ id, doc: { _id: id } })),
          }),
        );
    });

    it.each<[string, DatabaseDocument, string, boolean, boolean]>([
      // db, doc, description, may write, may read
      ['app-audit', auditRecord, 'an audit record', false, true],
      ['app-audit', { _id: 'Child:1' }, 'any other doc', false, true],
      ['app', auditRecord, 'an audit record', false, true],
      ['app-attachments', auditRecord, 'an audit record', false, true],
      ['app', { _id: 'Child:1' }, 'any other doc', true, true],
      ['app-audit', index, 'an index', true, true],
      ['app-audit', validation, 'a validation function', false, true],
      ['app', validation, 'a validation function', true, true],
    ])(
      'should decide for a user with all permissions in %s on %j (%s): write %s, read %s',
      async (db, doc, _description, mayWrite, mayRead) => {
        const can = await service.checkerFor(normalUser, db, [doc]);

        expect(can('create', doc)).toBe(mayWrite);
        expect(can('update', doc)).toBe(mayWrite);
        expect(can('delete', doc)).toBe(mayWrite);
        expect(can('read', doc)).toBe(mayRead);
      },
    );
  });

  describe('fetchExistingDocs', () => {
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
    ])('fails if CouchDB answers with %s', async (_case, answer, summary) => {
      jest.spyOn(mockCouchDBService, 'post').mockReturnValue(of(answer));

      await expect(
        service.fetchExistingDocs('app', [{ _id: 'Child:1' }]),
      ).rejects.toMatchObject({
        status: 502,
        message: 'Lookup of existing docs returned no list of rows',
        cause: { message: `CouchDB sent ${summary}` },
      });
    });
  });

  describe('canReadAll', () => {
    const everything: DocumentRule = { action: 'manage', subject: 'all' };

    it.each<[string, DocumentRule[], boolean]>([
      ['manage all', [everything], true],
      ['read all', [{ action: ['read', 'create'], subject: ['all'] }], true],
      ['no rules', [], false],
      ['update all', [{ action: 'update', subject: 'all' }], false],
      ['read one type', [{ action: 'read', subject: 'Child' }], false],
      [
        'read all with conditions',
        [{ action: 'read', subject: 'all', conditions: { public: true } }],
        false,
      ],
      [
        'read all except some docs',
        [
          everything,
          {
            action: 'read',
            subject: 'Child',
            inverted: true,
            conditions: { confidential: true },
          },
        ],
        false,
      ],
      [
        'manage all, but not manage one type',
        [everything, { action: 'manage', subject: 'Child', inverted: true }],
        false,
      ],
      [
        'manage all, but not change one type',
        [
          everything,
          { action: ['update', 'delete'], subject: 'Child', inverted: true },
        ],
        true,
      ],
    ])('with permission to %s', (_description, rules, expected) => {
      jest.spyOn(mockRulesService, 'getRulesForUser').mockReturnValue(rules);

      expect(service.canReadAll(normalUser, 'app')).toBe(expected);
      expect(service.canReadAll(normalUser, 'app-attachments')).toBe(false);
    });
  });

  describe('ability caching', () => {
    it('should reuse the cached ability for repeated calls with the same user', () => {
      const getRulesSpy = jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'read', subject: 'Aser' }]);

      const first = service.getAbilityFor(normalUser);
      const second = service.getAbilityFor(normalUser);

      expect(second).toBe(first);
      expect(getRulesSpy).toHaveBeenCalledTimes(1);
    });

    it('should build separate abilities for different users', () => {
      const getRulesSpy = jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'read', subject: 'Aser' }]);
      const otherUser = new UserInfo('other-id', 'otherUser', ['user_app']);

      const first = service.getAbilityFor(normalUser);
      const second = service.getAbilityFor(otherUser);

      expect(second).not.toBe(first);
      expect(getRulesSpy).toHaveBeenCalledTimes(2);
    });

    it('should rebuild the ability when the permission config changed', () => {
      const getRulesSpy = jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'read', subject: 'Aser' }]);

      const first = service.getAbilityFor(normalUser);
      permissionsChanged.next();
      const second = service.getAbilityFor(normalUser);

      expect(second).not.toBe(first);
      expect(getRulesSpy).toHaveBeenCalledTimes(2);
    });

    it('should discard cached abilities of all users on a config change', () => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'read', subject: 'Aser' }]);
      const otherUser = new UserInfo('other-id', 'otherUser', ['user_app']);

      const first = service.getAbilityFor(normalUser);
      const firstOther = service.getAbilityFor(otherUser);
      permissionsChanged.next();

      expect(service.getAbilityFor(normalUser)).not.toBe(first);
      expect(service.getAbilityFor(otherUser)).not.toBe(firstOther);
    });

    it('should cache the anonymous (public) ability separately from users', () => {
      const getRulesSpy = jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'read', subject: 'Aser' }]);

      const anonymous = service.getAbilityFor(undefined as any);
      const second = service.getAbilityFor(undefined as any);
      const userAbility = service.getAbilityFor(normalUser);

      expect(second).toBe(anonymous);
      expect(userAbility).not.toBe(anonymous);
      expect(getRulesSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('logical operators in conditions', () => {
    const childInCenter1: DatabaseDocument = {
      _id: 'Child:1',
      _rev: 'rev',
      center: 'center-1',
      assignedTo: 'User:someone-else',
      age: 10,
    } as DatabaseDocument;

    const abilityWithConditions = (conditions: Record<string, any>) => {
      jest
        .spyOn(mockRulesService, 'getRulesForUser')
        .mockReturnValue([{ action: 'read', subject: 'Child', conditions }]);
      return service.getAbilityFor(normalUser);
    };

    it('should allow access if one branch of a $or condition matches', () => {
      const ability = abilityWithConditions({
        $or: [{ center: 'center-1' }, { assignedTo: 'User:normalUser' }],
      });

      expect(ability.can('read', childInCenter1)).toBe(true);
    });

    it('should deny access if no branch of a $or condition matches', () => {
      const ability = abilityWithConditions({
        $or: [{ center: 'center-2' }, { assignedTo: 'User:normalUser' }],
      });

      expect(ability.can('read', childInCenter1)).toBe(false);
    });

    it('should evaluate a $and condition restricting the same field twice', () => {
      const ability = abilityWithConditions({
        $and: [{ age: { $gt: 5 } }, { age: { $lt: 18 } }],
      });

      expect(ability.can('read', childInCenter1)).toBe(true);
    });

    it('should deny access if one part of a $and condition does not match', () => {
      const ability = abilityWithConditions({
        $and: [{ age: { $gt: 50 } }, { age: { $lt: 18 } }],
      });

      expect(ability.can('read', childInCenter1)).toBe(false);
    });

    it('should evaluate a $not condition', () => {
      const ability = abilityWithConditions({
        center: { $not: { $eq: 'center-2' } },
      });

      expect(ability.can('read', childInCenter1)).toBe(true);
    });

    it('should evaluate a $nor condition', () => {
      const ability = abilityWithConditions({ $nor: [{ center: 'center-2' }] });

      expect(ability.can('read', childInCenter1)).toBe(true);
    });

    it('should combine a $or with a sibling condition as an implicit and', () => {
      const ability = abilityWithConditions({
        assignedTo: 'User:someone-else',
        $or: [{ center: 'center-1' }, { center: 'center-2' }],
      });

      expect(ability.can('read', childInCenter1)).toBe(true);
    });

    it('should still evaluate plain field operators', () => {
      const ability = abilityWithConditions({ center: { $in: ['center-1'] } });

      expect(ability.can('read', childInCenter1)).toBe(true);
      expect(
        ability.can('read', { ...childInCenter1, center: 'center-2' }),
      ).toBe(false);
    });
  });
  describe('unusable conditions', () => {
    const child: DatabaseDocument = {
      _id: 'Child:1',
      _rev: 'rev',
      center: 'center-1',
    } as DatabaseDocument;

    const abilityForRules = (rules: any[]) => {
      jest.spyOn(mockRulesService, 'getRulesForUser').mockReturnValue(rules);
      return service.getAbilityFor(normalUser);
    };

    it('should deny rather than throw for an empty logical array', () => {
      const ability = abilityForRules([
        { action: 'read', subject: 'Child', conditions: { $or: [] } },
      ]);

      expect(() => ability.can('read', child)).not.toThrow();
      expect(ability.can('read', child)).toBe(false);
    });

    it('should deny rather than throw for a nested empty logical array', () => {
      const ability = abilityForRules([
        {
          action: 'read',
          subject: 'Child',
          conditions: { $or: [{ $and: [] }] },
        },
      ]);

      expect(() => ability.can('read', child)).not.toThrow();
      expect(ability.can('read', child)).toBe(false);
    });

    it('should deny rather than throw when a logical operator is not an array', () => {
      const ability = abilityForRules([
        { action: 'read', subject: 'Child', conditions: { $or: 'nope' } },
      ]);

      expect(() => ability.can('read', child)).not.toThrow();
      expect(ability.can('read', child)).toBe(false);
    });

    it('should still apply a valid rule when another rule for the same subject is unusable', () => {
      const ability = abilityForRules([
        {
          action: 'read',
          subject: 'Child',
          conditions: { center: 'center-1' },
        },
        { action: 'read', subject: 'Child', conditions: { $or: [] } },
      ]);

      expect(() => ability.can('read', child)).not.toThrow();
      expect(ability.can('read', child)).toBe(true);
    });

    it('should not widen access when an inverted rule has unusable conditions', () => {
      const ability = abilityForRules([
        { action: 'read', subject: 'Child' },
        {
          action: 'read',
          subject: 'Child',
          inverted: true,
          conditions: { $or: [] },
        },
      ]);

      expect(() => ability.can('read', child)).not.toThrow();
      expect(ability.can('read', child)).toBe(false);
    });
  });
});
