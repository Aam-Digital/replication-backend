import {
  BadGatewayException,
  ExecutionContext,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { setUser } from '@sentry/node';
import { UserInfo } from '../../../restricted-endpoints/session/user-auth.dto';
import { BasicAuthGuard } from '../basic-auth/basic-auth.guard';
import { JwtBearerGuard } from '../jwt-bearer/jwt-bearer.guard';
import { JwtCookieGuard } from '../jwt-cookie/jwt-cookie.guard';
import { TOKEN_KEY } from '../../cookie/cookie.service';
import { CombinedAuthGuard } from './combined-auth.guard';

jest.mock('@sentry/node', () => ({
  ...jest.requireActual('@sentry/node'),
  setUser: jest.fn(),
}));

describe('CombinedAuthGuard', () => {
  const basicAuthGuard: BasicAuthGuard = {
    canActivate: () => Promise.reject(new UnauthorizedException()),
  } as any;
  const jwtCookieGuard: JwtCookieGuard = {
    canActivate: () => Promise.reject(new UnauthorizedException()),
  } as any;
  const jwtBearerGuard: JwtBearerGuard = {
    canActivate: () => Promise.reject(new UnauthorizedException()),
  } as any;
  const reflector: Reflector = { getAllAndOverride: () => false } as any;
  let guard: CombinedAuthGuard;
  const mockContext: ExecutionContext = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => ({}) }),
  } as any;

  beforeEach(() => {
    jest.restoreAllMocks();
    guard = new CombinedAuthGuard(
      basicAuthGuard,
      jwtCookieGuard,
      jwtBearerGuard,
      reflector,
    );
  });

  it('should be defined', () => {
    expect(guard).toBeDefined();
  });

  it('[GUARD] should not throw error if user is not logged in', () => {
    return expect(guard.canActivate(mockContext)).resolves.toBe(true);
  });

  /** an ExecutionContext for the given request (and a mocked response) */
  function contextFor(req: object) {
    const res = { clearCookie: jest.fn() };
    const context: ExecutionContext = {
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as any;
    return { context, res };
  }

  it('[GUARD] should pass a request without credentials as anonymous user', async () => {
    const req: any = { headers: {}, cookies: {}, user: 'stale' };

    await expect(guard.canActivate(contextFor(req).context)).resolves.toBe(
      true,
    );
    expect(req.user).toBeUndefined();
  });

  it.each(['', 'some-jwt'])(
    '[GUARD] should treat the auth cookie "%s" as no credentials',
    async (cookie) => {
      const req: any = { headers: {}, cookies: { [TOKEN_KEY]: cookie } };

      await expect(guard.canActivate(contextFor(req).context)).resolves.toBe(
        true,
      );
      expect(req.user).toBeUndefined();
    },
  );

  it('[GUARD] should reject an invalid (e.g. expired) Bearer token instead of treating the request as anonymous', async () => {
    const req = { headers: { authorization: 'Bearer expired.jwt.token' } };

    await expect(guard.canActivate(contextFor(req).context)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('[GUARD] should reject invalid Basic credentials instead of treating the request as anonymous', async () => {
    const req = {
      headers: {
        authorization: 'Basic ' + Buffer.from('user:wrong').toString('base64'),
      },
    };

    await expect(guard.canActivate(contextFor(req).context)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('[GUARD] should clear an auth cookie sent next to invalid credentials', async () => {
    const req = {
      headers: { authorization: 'Bearer expired.jwt.token' },
      cookies: { [TOKEN_KEY]: 'some-jwt' },
    };
    const { context, res } = contextFor(req);

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(res.clearCookie).toHaveBeenCalledWith(TOKEN_KEY, {
      httpOnly: true,
    });
  });

  it('[GUARD] should authenticate with a valid Bearer token even if another credential is invalid', async () => {
    const user = new UserInfo('user-id', 'testUser', []);
    jest
      .spyOn(jwtBearerGuard, 'canActivate')
      .mockImplementation((context: ExecutionContext) => {
        context.switchToHttp().getRequest().user = user;
        return Promise.resolve(true);
      });
    const req: any = {
      headers: { authorization: 'Bearer valid.jwt.token' },
      cookies: { [TOKEN_KEY]: 'invalid-jwt' },
    };
    const { context, res } = contextFor(req);

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(req.user).toBe(user);
    expect(res.clearCookie).not.toHaveBeenCalled();
  });

  it.each([
    ['Basic', basicAuthGuard, new BadGatewayException()],
    ['Bearer', jwtBearerGuard, new ServiceUnavailableException()],
  ])(
    '[GUARD] should pass on the error if %s credentials could not be checked, unless another credential is valid',
    async (_name, failingGuard, outage) => {
      jest.spyOn(failingGuard, 'canActivate').mockRejectedValue(outage);
      const req = {
        headers: { authorization: 'some credentials' },
        cookies: { [TOKEN_KEY]: 'some-jwt' },
      };

      await expect(guard.canActivate(contextFor(req).context)).rejects.toBe(
        outage,
      );

      jest.spyOn(jwtCookieGuard, 'canActivate').mockResolvedValue(true);
      await expect(guard.canActivate(contextFor(req).context)).resolves.toBe(
        true,
      );
    },
  );

  it('[GUARD] should throw unauthorized exception if login is required', () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(true);

    return expect(guard.canActivate(mockContext)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('[MIDDLEWARE/GUARD] should assign user to sentry after a successful authentication', async () => {
    jest.spyOn(basicAuthGuard, 'canActivate').mockResolvedValue(true);
    const user = new UserInfo('user-id', 'testUser', []);
    const setUserMock = jest.mocked(setUser);
    setUserMock.mockClear();

    await guard.use({ user } as any, undefined as any, () => undefined);

    expect(setUserMock).toHaveBeenCalledWith({ username: 'testUser' });

    setUserMock.mockClear();
    jest
      .spyOn(mockContext, 'switchToHttp')
      .mockReturnValue({ getRequest: () => ({ user }) } as any);

    await guard.canActivate(mockContext);

    expect(setUserMock).toHaveBeenCalledWith({ username: 'testUser' });
  });

  it('[MIDDLEWARE] should call next if authentication passes', async () => {
    jest.spyOn(jwtCookieGuard, 'canActivate').mockResolvedValue(true);
    let funCalled = false;
    const user = new UserInfo('user-id', 'testUser', []);

    await guard.use(
      { user } as any,
      undefined as any,
      () => (funCalled = true),
    );

    expect(funCalled).toBe(true);
  });
});
