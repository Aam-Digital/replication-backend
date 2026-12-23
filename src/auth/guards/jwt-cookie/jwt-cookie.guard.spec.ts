import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { of } from 'rxjs';
import { CouchdbService } from '../../../couchdb/couchdb.service';
import { CookieService, TOKEN_KEY } from '../../cookie/cookie.service';
import { JwtCookieStrategy } from './jwt-cookie-strategy.service';
import { JwtCookieGuard } from './jwt-cookie.guard';

describe('JwtCookieGuard', () => {
  const secret = 'test-secret';

  it('should reject a correctly signed cookie and not renew it', async () => {
    // creating the strategy registers it with passport
    new JwtCookieStrategy(
      { get: () => secret } as unknown as ConfigService,
      { get: () => of({}) } as unknown as CouchdbService,
    );
    const jwtService = new JwtService({ secret });
    const token = jwtService.sign({ sub: 'id', name: 'admin', roles: [] });
    const req: any = { headers: {}, cookies: { [TOKEN_KEY]: token } };
    const res = { cookie: jest.fn() };
    const context = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as ExecutionContext;

    const guard = new JwtCookieGuard(new CookieService(jwtService));

    await expect(guard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(req.user).toBeUndefined();
    expect(res.cookie).not.toHaveBeenCalled();
  });
});
