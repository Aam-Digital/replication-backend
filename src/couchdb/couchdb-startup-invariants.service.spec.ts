import { HttpException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { defer, NEVER, of, throwError } from 'rxjs';
import { RulesService } from '../permissions/rules/rules.service';
import { CouchdbStartupInvariantsService } from './couchdb-startup-invariants.service';
import { CouchdbService } from './couchdb.service';

type SecurityDoc = {
  admins?: { names?: string[]; roles?: string[] };
  members?: { names?: string[]; roles?: string[] };
};

function fakeHttpException(status: number): HttpException {
  return new HttpException({ error: 'fake' }, status);
}

describe('CouchdbStartupInvariantsService', () => {
  let couchdbService: jest.Mocked<Pick<CouchdbService, 'createDb' | 'get'>>;
  let configService: ConfigService;
  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let createDbAttempts: number;

  /** the canonical document create-couchdb.sh's --with-permissions mode applies */
  const lockedDownSecurity: SecurityDoc = {
    admins: { names: [], roles: ['_admin'] },
    members: { names: [], roles: ['_admin'] },
  };

  const emptySecurity: SecurityDoc = {
    admins: { names: [], roles: [] },
    members: { names: [], roles: [] },
  };

  /** exactly what couch_bt_engine:set_default_security_object/4 persists for `default_security = admin_only` - no `names` key at all */
  const couchdbPersistedDefaultSecurity: SecurityDoc = {
    admins: { roles: ['_admin'] },
    members: { roles: ['_admin'] },
  };

  beforeEach(() => {
    couchdbService = {
      createDb: jest.fn().mockReturnValue(of({ ok: true })),
      get: jest.fn(),
    };
    configService = { get: jest.fn().mockReturnValue(undefined) } as any;
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function buildService(): CouchdbStartupInvariantsService {
    return new CouchdbStartupInvariantsService(
      couchdbService as unknown as CouchdbService,
      configService,
    );
  }

  /**
   * Stubs `couchdbService` for all checks at once, defaulting to the
   * happy path (databases created, both primary dbs and every other known
   * database locked down, no jwt_keys) and overriding only what a test
   * cares about.
   */
  function stubCouchdb({
    securityByDb = {},
    jwtKeys = 'absent',
    allDbs = ['app', 'app-attachments', '_users', 'report-calculation'],
    allDbsResult = 'ok',
    createDbFailures = { status: 502, times: 0 },
  }: {
    securityByDb?: Record<string, SecurityDoc | 'unreadable'>;
    jwtKeys?: 'absent' | 'forbidden' | Record<string, string>;
    allDbs?: string[];
    allDbsResult?: 'ok' | 'forbidden';
    /** the first `times` attempts to create a database fail with `status` */
    createDbFailures?: { status: number; times: number };
  } = {}) {
    createDbAttempts = 0;
    couchdbService.createDb.mockReturnValue(
      // like the real HTTP call, every retry (re-subscription) is a new request
      defer(() =>
        ++createDbAttempts <= createDbFailures.times
          ? throwError(() => fakeHttpException(createDbFailures.status))
          : of({ ok: true }),
      ),
    );
    couchdbService.get.mockImplementation((db?: string, docId?: unknown) => {
      if (db === undefined && docId === '_all_dbs') {
        if (allDbsResult === 'forbidden')
          return throwError(() => fakeHttpException(403)) as any;
        return of(allDbs) as any;
      }
      if (docId === '_security') {
        const security = securityByDb[db!];
        if (security === 'unreadable') {
          return throwError(() => new Error('unreadable response')) as any;
        }
        return of(security ?? lockedDownSecurity) as any;
      }
      if (Array.isArray(docId) && docId.at(-1) === 'jwt_keys') {
        if (jwtKeys === 'absent')
          return throwError(() => fakeHttpException(404)) as any;
        if (jwtKeys === 'forbidden')
          return throwError(() => fakeHttpException(403)) as any;
        return of(jwtKeys) as any;
      }
      return of(undefined) as any;
    });
  }

  it('creates the primary and attachments databases (idempotent)', async () => {
    stubCouchdb();
    const service = buildService();

    await service.onModuleInit();

    expect(couchdbService.createDb).toHaveBeenCalledWith('app');
    expect(couchdbService.createDb).toHaveBeenCalledWith('app-attachments');
  });

  describe('while CouchDB is not reachable yet', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('retries creating the databases until CouchDB answers', async () => {
      stubCouchdb({ createDbFailures: { status: 502, times: 2 } });
      const init = buildService().onModuleInit();

      await jest.advanceTimersByTimeAsync(3_000);

      await init;
      expect(createDbAttempts).toBe(4); // app: 2 failures + success, attachments: success
    });

    it('gives up after the retry budget so startup fails', async () => {
      stubCouchdb({ createDbFailures: { status: 502, times: Infinity } });
      const init = buildService().onModuleInit();
      const assertion = expect(init).rejects.toBeInstanceOf(HttpException);

      await jest.advanceTimersByTimeAsync(120_000);

      await assertion;
      expect(createDbAttempts).toBe(
        CouchdbStartupInvariantsService.CREATE_DB_MAX_RETRIES + 1,
      );
    });

    it('does not retry an error that is not transient', async () => {
      stubCouchdb({ createDbFailures: { status: 401, times: Infinity } });

      await expect(buildService().onModuleInit()).rejects.toBeInstanceOf(
        HttpException,
      );
      expect(createDbAttempts).toBe(1);
    });
  });

  it('uses PERMISSION_DB instead of the default "app" when configured', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) =>
      key === RulesService.ENV_PERMISSION_DB ? 'custom-db' : undefined,
    );
    stubCouchdb();
    const service = buildService();

    await service.onModuleInit();
    await service.runSecurityChecks();

    expect(couchdbService.createDb).toHaveBeenCalledWith('custom-db');
    expect(couchdbService.createDb).toHaveBeenCalledWith('app-attachments');
    expect(couchdbService.get).toHaveBeenCalledWith('custom-db', '_security');
  });

  it('does not wait for the security checks before completing startup', async () => {
    stubCouchdb();
    couchdbService.get.mockReturnValue(NEVER as any);
    const service = buildService();

    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });

  it('logs nothing on the full happy path (locked-down security everywhere, no jwt_keys)', async () => {
    stubCouchdb();
    const service = buildService();

    await service.runSecurityChecks();

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  describe('_security', () => {
    it.each<[string, SecurityDoc]>([
      ['admins.roles re-asserted as _admin', lockedDownSecurity],
      [
        'admins fully empty (no extra grant, no explicit _admin role either)',
        {
          admins: { names: [], roles: [] },
          members: { names: [], roles: ['_admin'] },
        },
      ],
    ])('does not log CRITICAL when %s', async (_label, security) => {
      stubCouchdb({ securityByDb: { app: security } });
      const service = buildService();

      await service.runSecurityChecks();

      expect(errorSpy).not.toHaveBeenCalled();
    });

    it.each<[string, SecurityDoc, RegExp]>([
      ['is empty', emptySecurity, /empty _security document/],
      [
        'grants a permissive member role',
        {
          admins: { names: [], roles: [] },
          members: { names: [], roles: ['user_app'] },
        },
        /non-admin-only/,
      ],
      [
        'grants an extra db admin name',
        {
          admins: { names: ['some-other-user'], roles: [] },
          members: { names: [], roles: ['_admin'] },
        },
        /non-admin-only/,
      ],
      [
        'grants the _admin role plus another member role',
        {
          admins: { names: [], roles: ['_admin'] },
          members: { names: [], roles: ['_admin', 'user_app'] },
        },
        /non-admin-only/,
      ],
    ])(
      "logs CRITICAL when the primary db's _security %s",
      async (_label, security, messagePattern) => {
        stubCouchdb({ securityByDb: { app: security } });
        const service = buildService();

        await service.runSecurityChecks();

        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringMatching(messagePattern),
          expect.objectContaining({ db: 'app' }),
        );
      },
    );

    it('logs CRITICAL for the attachments db too (both dbs are checked independently)', async () => {
      stubCouchdb({
        securityByDb: {
          'app-attachments': {
            admins: { names: [], roles: [] },
            members: { names: [], roles: ['user_app'] },
          },
        },
      });
      const service = buildService();

      await service.runSecurityChecks();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('non-admin-only'),
        expect.objectContaining({ db: 'app-attachments' }),
      );
    });

    it('logs CRITICAL but still checks the other db when a _security document is unreadable', async () => {
      stubCouchdb({ securityByDb: { app: 'unreadable' } });
      const service = buildService();

      await service.runSecurityChecks();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/CRITICAL.*Could not verify/),
        expect.objectContaining({ db: 'app', error: 'unreadable response' }),
      );
      expect(couchdbService.get).toHaveBeenCalledWith(
        'app-attachments',
        '_security',
      );
      expect(couchdbService.get).toHaveBeenCalledWith(undefined, [
        '_node',
        '_local',
        '_config',
        'jwt_keys',
      ]);
    });
  });

  describe('jwt_keys', () => {
    it('logs CRITICAL when jwt_keys is configured', async () => {
      stubCouchdb({ jwtKeys: { 'rsa:kid1': '-----BEGIN PUBLIC KEY-----...' } });
      const service = buildService();

      await service.runSecurityChecks();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('CRITICAL'),
        expect.objectContaining({ configuredKeyIds: ['rsa:kid1'] }),
      );
    });

    it('logs "could not verify" instead of failing when the check is forbidden', async () => {
      stubCouchdb({ jwtKeys: 'forbidden' });
      const service = buildService();

      await service.runSecurityChecks();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not verify'),
        expect.anything(),
      );
    });
  });

  describe('the other databases on the server', () => {
    it("does not double-log when the primary db's _security is empty (it is not checked again as part of /_all_dbs)", async () => {
      stubCouchdb({ securityByDb: { app: emptySecurity } });
      const service = buildService();

      await service.runSecurityChecks();

      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('logs CRITICAL for any other database whose _security grants a non-admin role', async () => {
      stubCouchdb({
        securityByDb: {
          'report-calculation': {
            admins: { names: [], roles: [] },
            members: { names: [], roles: ['user_app'] },
          },
        },
      });
      const service = buildService();

      await service.runSecurityChecks();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/non-admin-only/),
        expect.objectContaining({ db: 'report-calculation' }),
      );
    });

    it('logs CRITICAL for any other database on the server whose _security is empty', async () => {
      stubCouchdb({
        securityByDb: { 'report-calculation': emptySecurity },
      });
      const service = buildService();

      await service.runSecurityChecks();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/empty _security document/),
        expect.objectContaining({ db: 'report-calculation' }),
      );
    });

    it('does not flag a database whose _security was persisted admin-only by CouchDB itself (no explicit PUT ever made)', async () => {
      stubCouchdb({
        allDbs: ['app', 'app-attachments', '_users', 'report-calculation'],
        securityByDb: {
          _users: couchdbPersistedDefaultSecurity,
          'report-calculation': couchdbPersistedDefaultSecurity,
        },
      });
      const service = buildService();

      await service.runSecurityChecks();

      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('logs CRITICAL but still checks remaining databases when a _security document is unreadable', async () => {
      stubCouchdb({
        securityByDb: {
          _users: 'unreadable',
          'report-calculation': emptySecurity,
        },
      });
      const service = buildService();

      await service.runSecurityChecks();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/CRITICAL.*Could not verify/),
        expect.objectContaining({ db: '_users', error: 'unreadable response' }),
      );
      // the database after the unreadable one is still checked
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/empty _security document/),
        expect.objectContaining({ db: 'report-calculation' }),
      );
    });

    it('warns but still checks the primary databases when /_all_dbs is forbidden', async () => {
      stubCouchdb({
        allDbsResult: 'forbidden',
        securityByDb: { app: emptySecurity },
      });
      const service = buildService();

      await service.runSecurityChecks();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not list the CouchDB databases'),
        expect.anything(),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/empty _security document/),
        expect.objectContaining({ db: 'app' }),
      );
    });
  });
});
