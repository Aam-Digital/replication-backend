import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { PlainDbNameGuard } from './plain-db-name.guard';

function contextWithParams(params: Record<string, string>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ params }) }),
  } as unknown as ExecutionContext;
}

describe('PlainDbNameGuard', () => {
  const guard = new PlainDbNameGuard();

  it.each(['app', 'app-attachments', 'notifications_0a1b2c3d-user'])(
    'lets the database name %s pass',
    (db) => {
      expect(guard.canActivate(contextWithParams({ db }))).toBe(true);
    },
  );

  it.each([
    ['a percent-encoded character', 'app%2Dattachments'],
    ['a slash', 'app-attachments/'],
    ['a path traversal', 'x/../app-attachments'],
    ['a query string', 'app-attachments?'],
    ['upper case letters', 'App-attachments'],
    ['a leading digit', '1app'],
    ['an empty name', ''],
    ['a leading underscore (system database)', '_users'],
    ['a leading underscore (server endpoint)', '_all_dbs'],
  ])('rejects a database name with %s', (_case, db) => {
    expect(() => guard.canActivate(contextWithParams({ db }))).toThrow(
      BadRequestException,
    );
  });

  it('ignores routes without a database and other params', () => {
    expect(guard.canActivate(contextWithParams({}))).toBe(true);
    expect(
      guard.canActivate(contextWithParams({ db: 'app', docId: 'Child%3A1' })),
    ).toBe(true);
  });

  it.each([
    [{ docId: '_all_docs' }],
    [{ docId: '_design' }],
    [{ docId: '_DESIGN/x' }],
    [{ docId: '_all_docs', property: 'x' }],
    [{ docId: '_design/x', property: '_info' }],
    [{ docId: '_local/x', property: 'x' }],
  ])('rejects the document of %j', (params) => {
    expect(() =>
      guard.canActivate(contextWithParams({ db: 'app', ...params })),
    ).toThrow(BadRequestException);
  });

  it.each([
    [{ docId: 'Child:1' }],
    [{ docId: 'Child:1', property: 'photo' }],
    [{ docId: '_design/x' }],
    [{ docId: '_local/_x' }],
  ])('lets the document of %j pass', (params) => {
    expect(guard.canActivate(contextWithParams({ db: 'app', ...params }))).toBe(
      true,
    );
  });
});
