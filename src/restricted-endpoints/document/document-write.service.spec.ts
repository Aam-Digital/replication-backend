import {
  BadRequestException,
  ForbiddenException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { DocumentWriteService } from './document-write.service';
import { UserInfo } from '../session/user-auth.dto';
import {
  Action,
  detectDocumentType,
  DocumentAbility,
  createDocumentAbility,
} from '../../permissions/permission/permission.service';
import { DocumentRule } from '../../permissions/rules/rules.service';

const user = new UserInfo('user-id', 'User:1', ['admin']);

function makeAbility(rules: DocumentRule[]) {
  return createDocumentAbility(rules, {
    detectSubjectType: detectDocumentType,
  });
}

function makeService(opts?: { existingDoc?: any; ability?: DocumentAbility }) {
  const couchdb = {
    get: jest
      .fn()
      .mockReturnValue(
        opts?.existingDoc
          ? of(opts.existingDoc)
          : throwError(() => new NotFoundException()),
      ),
    put: jest.fn().mockReturnValue(of({ ok: true, id: 'x', rev: '2-new' })),
    delete: jest.fn().mockReturnValue(of({ ok: true, id: 'x', rev: '2-del' })),
  };
  const ability =
    opts?.ability ?? makeAbility([{ subject: 'all', action: 'manage' }]);
  const permission = {
    isAllowedTo: jest.fn(async (action: Action, doc: any) =>
      ability.can(action, doc),
    ),
    getAbilityFor: () => ability,
  };
  const audit = { record: jest.fn() };
  const attachmentCleanup = { cleanupForDeletedDocs: jest.fn() };
  const service = new DocumentWriteService(
    couchdb as any,
    permission as any,
    audit as any,
    attachmentCleanup as any,
  );
  return { service, couchdb, permission, audit, attachmentCleanup };
}

const nameOnlyAbility = makeAbility([
  { subject: 'Child', action: ['read', 'update'], fields: ['name'] },
]);

it('records a create when the document does not exist yet', async () => {
  const { service, audit } = makeService();
  const doc = { _id: 'Child:1', name: 'A' };

  await service.putDocument('app', 'Child:1', doc, user);

  expect(audit.record).toHaveBeenCalledTimes(1);
  const [db, entries, recordedUser] = audit.record.mock.calls[0];
  expect(db).toBe('app');
  expect(recordedUser).toBe(user);
  expect(entries[0].operation).toBe('create');
  expect(entries[0].newRev).toBe('2-new');
});

it('records an update with the deep-cloned before-state (pre-mutation)', async () => {
  const existingDoc = { _id: 'Child:1', _rev: '1-a', name: 'A' };
  const { service, audit } = makeService({
    existingDoc,
    ability: nameOnlyAbility,
  });

  await service.putDocument(
    'app',
    'Child:1',
    { _id: 'Child:1', _rev: '1-a', name: 'B' },
    user,
  );

  const entry = audit.record.mock.calls[0][1][0];
  expect(entry.operation).toBe('update');
  // before-state retains the original value although applyPermissions mutated
  // the existing doc in place into the final written doc
  expect(entry.existingDoc.name).toBe('A');
  expect(entry.newDoc.name).toBe('B');
});

it.each([
  ['an outdated _rev in the body', { _rev: '1-old' }, undefined, '1-old'],
  [
    'If-Match, which wins over the body',
    { _rev: '1-old' },
    '1-match',
    '1-match',
  ],
  ['no revision', {}, undefined, undefined],
])(
  "forwards the request's revision for a field-limited user: %s",
  async (_case, revision, ifMatch, expectedRev) => {
    const { service, couchdb } = makeService({
      existingDoc: { _id: 'Child:1', _rev: '2-current', name: 'A' },
      ability: nameOnlyAbility,
    });

    await service.putDocument(
      'app',
      'Child:1',
      { ...revision, name: 'B' },
      user,
      ifMatch,
    );

    expect(couchdb.put.mock.calls[0][1]._rev).toBe(expectedRev);
  },
);

it('forwards If-Match for a doc that does not exist anymore, instead of recreating it', async () => {
  const { service, couchdb } = makeService();

  await service.putDocument('app', 'Child:1', { name: 'B' }, user, '1-match');

  expect(couchdb.put.mock.calls[0][1]._rev).toBe('1-match');
});

it('records a delete with the _deleted after-state', async () => {
  const existingDoc = { _id: 'Child:1', _rev: '1-a', name: 'A' };
  const { service, audit } = makeService({ existingDoc });

  await service.deleteDocument('app', 'Child:1', user, { rev: '1-a' });

  const entry = audit.record.mock.calls[0][1][0];
  expect(entry.operation).toBe('delete');
  expect(entry.newDoc._deleted).toBe(true);
  expect(entry.newRev).toBe('2-del');
});

it('cleans up the attachments doc after a successful delete', async () => {
  const existingDoc = { _id: 'Child:1', _rev: '1-a', name: 'A' };
  const { service, attachmentCleanup } = makeService({ existingDoc });

  await service.deleteDocument('app', 'Child:1', user, { rev: '1-a' });

  expect(attachmentCleanup.cleanupForDeletedDocs).toHaveBeenCalledWith('app', [
    'Child:1',
  ]);
});

describe('PUT with _deleted', () => {
  const existingDoc = { _id: 'Child:1', _rev: '1-a', name: 'A' };
  const put = (service: DocumentWriteService) =>
    service.putDocument(
      'app',
      'Child:1',
      { _deleted: true, reason: 'duplicate' },
      user,
      '1-a',
    );

  it('is refused for a user who may only update the doc', async () => {
    const ability = makeAbility([{ subject: 'Child', action: 'update' }]);
    const { service, couchdb } = makeService({ existingDoc, ability });

    await expect(put(service)).rejects.toThrow(UnauthorizedException);
    expect(couchdb.put).not.toHaveBeenCalled();
  });

  it.each<[string, DocumentRule[]]>([
    ['without update permission', []],
    [
      'with updates limited to some fields',
      [{ subject: 'Child', action: 'update', fields: ['name'] }],
    ],
  ])(
    'is forwarded as sent and handled as a deletion (%s)',
    async (_case, updateRules) => {
      const ability = makeAbility([
        { subject: 'Child', action: 'delete' },
        ...updateRules,
      ]);
      const { service, couchdb, audit, attachmentCleanup } = makeService({
        existingDoc,
        ability,
      });

      await put(service);

      const sentDoc = {
        _id: 'Child:1',
        _rev: '1-a',
        _deleted: true,
        reason: 'duplicate',
      };
      expect(couchdb.put).toHaveBeenCalledWith('app', sentDoc);
      expect(audit.record).toHaveBeenCalledWith(
        'app',
        [
          {
            existingDoc,
            newDoc: sentDoc,
            newRev: '2-new',
            operation: 'delete',
          },
        ],
        user,
      );
      expect(attachmentCleanup.cleanupForDeletedDocs).toHaveBeenCalledWith(
        'app',
        ['Child:1'],
      );
    },
  );

  it('needs create permission but is audited as a deletion if there is no current doc', async () => {
    const ability = makeAbility([{ subject: 'Child', action: 'create' }]);
    const { service, audit } = makeService({ ability });

    await put(service);

    const entry = audit.record.mock.calls[0][1][0];
    expect(entry.operation).toBe('delete');
  });
});

it.each([
  [
    'DELETE',
    (service: DocumentWriteService) =>
      service.deleteDocument('app-attachments', 'Child:1', user, {
        rev: '1-a',
      }),
  ],
  [
    'PUT with _deleted',
    (service: DocumentWriteService) =>
      service.putDocument(
        'app-attachments',
        'Child:1',
        { _id: 'Child:1', _rev: '1-a', _deleted: true },
        user,
      ),
  ],
])(
  'refuses to delete a whole attachments doc (%s), which only the server does with its entity',
  async (_method, write) => {
    const existingDoc = { _id: 'Child:1', _rev: '1-a' };
    const { service, couchdb } = makeService({ existingDoc });

    await expect(write(service)).rejects.toThrow(ForbiddenException);
    expect(couchdb.delete).not.toHaveBeenCalled();
    expect(couchdb.put).not.toHaveBeenCalled();
  },
);

it.each([
  ['_design/index', 'new'],
  ['Child:1', 'existing'],
])('checks the permission to update %s on the %s doc', async (_id, checked) => {
  const docs: Record<string, object> = {
    existing: { _id, _rev: '1-a', x: 1 },
    new: { _id, _rev: '1-a', x: 2 },
  };
  const { service, permission } = makeService({ existingDoc: docs.existing });

  await service.putDocument('app', _id, { ...docs.new }, user);

  expect(permission.isAllowedTo).toHaveBeenCalledWith(
    'update',
    docs[checked],
    user,
    'app',
  );
});

describe('updating a whole attachments doc', () => {
  const existingDoc = {
    _id: 'Child:1',
    _rev: '1-a',
    _attachments: { photo: { stub: true } },
  };

  it.each([
    ['_rev in the body', { _id: 'Child:1', _rev: '1-a' }, undefined],
    ['If-Match header', { _id: 'Child:1' }, '1-a'],
  ])(
    'refuses an overwrite with %s, which would drop all its files',
    async (_rev, doc, ifMatch) => {
      const { service, couchdb, audit } = makeService({ existingDoc });

      await expect(
        service.putDocument('app-attachments', 'Child:1', doc, user, ifMatch),
      ).rejects.toThrow(ForbiddenException);
      expect(couchdb.put).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it('answers a write without rev with a conflict, like CouchDB does for a concurrent create', async () => {
    const { service, couchdb } = makeService({ existingDoc });

    await expect(
      service.putDocument('app-attachments', 'Child:1', {}, user),
    ).rejects.toMatchObject({
      status: HttpStatus.CONFLICT,
      response: { error: 'conflict' },
    });
    expect(couchdb.put).not.toHaveBeenCalled();
  });

  it('fails instead of overwriting the doc if looking it up fails', async () => {
    const { service, couchdb } = makeService({ existingDoc });
    couchdb.get.mockReturnValue(
      throwError(() => new ServiceUnavailableException()),
    );

    await expect(
      service.putDocument(
        'app-attachments',
        'Child:1',
        { _id: 'Child:1', _rev: '1-a' },
        user,
      ),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(couchdb.put).not.toHaveBeenCalled();
  });

  it('creates a doc that does not exist (yet or anymore)', async () => {
    const { service, couchdb } = makeService();

    await service.putDocument('app-attachments', 'Child:1', {}, user);

    expect(couchdb.put).toHaveBeenCalledWith('app-attachments', {
      _id: 'Child:1',
    });
  });
});

it.each([
  [
    'DELETE',
    (service: DocumentWriteService) =>
      service.deleteDocument('app%2Dattachments', 'Child:1', user, {
        rev: '1-a',
      }),
  ],
  [
    'PUT with _deleted',
    (service: DocumentWriteService) =>
      service.putDocument(
        'app%2Dattachments',
        'Child:1',
        { _id: 'Child:1', _rev: '1-a', _deleted: true },
        user,
      ),
  ],
])(
  'rejects a percent-encoded db name (%s), which CouchDB would decode to the attachments db',
  async (_method, write) => {
    const existingDoc = { _id: 'Child:1', _rev: '1-a' };
    const { service, couchdb } = makeService({ existingDoc });

    await expect(write(service)).rejects.toThrow(BadRequestException);
    expect(couchdb.get).not.toHaveBeenCalled();
    expect(couchdb.delete).not.toHaveBeenCalled();
    expect(couchdb.put).not.toHaveBeenCalled();
  },
);

it('does not clean up attachments when delete permission is missing', async () => {
  const existingDoc = { _id: 'Child:1', _rev: '1-a', name: 'A' };
  const { service, permission, attachmentCleanup } = makeService({
    existingDoc,
  });
  permission.isAllowedTo.mockResolvedValue(false);

  await expect(
    service.deleteDocument('app', 'Child:1', user),
  ).rejects.toThrow();
  expect(attachmentCleanup.cleanupForDeletedDocs).not.toHaveBeenCalled();
});

it('does not write or audit when create permission is missing', async () => {
  const { service, couchdb, permission, audit } = makeService();
  permission.isAllowedTo.mockResolvedValue(false);

  await expect(
    service.putDocument('app', 'Child:1', { _id: 'Child:1' }, user),
  ).rejects.toThrow();
  expect(couchdb.put).not.toHaveBeenCalled();
  expect(audit.record).not.toHaveBeenCalled();
});
