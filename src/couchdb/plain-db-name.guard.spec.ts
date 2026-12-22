import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { PlainDbNameGuard } from './plain-db-name.guard';

function contextWithParams(params: Record<string, string>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ params }) }),
  } as unknown as ExecutionContext;
}

describe('PlainDbNameGuard', () => {
  const guard = new PlainDbNameGuard();

  it.each([
    'app',
    'app-attachments',
    'notifications_0a1b2c3d-user',
    '_users',
    '_all_dbs',
  ])('lets the database name %s pass', (db) => {
    expect(guard.canActivate(contextWithParams({ db }))).toBe(true);
  });

  it.each([
    ['a percent-encoded character', 'app%2Dattachments'],
    ['a slash', 'app-attachments/'],
    ['a path traversal', 'x/../app-attachments'],
    ['a query string', 'app-attachments?'],
    ['upper case letters', 'App-attachments'],
    ['a leading digit', '1app'],
    ['an empty name', ''],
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
});
