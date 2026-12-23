import { ExecutionContext, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UserInfo } from '../../restricted-endpoints/session/user-auth.dto';
import { CookieJwtPayload } from '../jwt-payload.types';

export const TOKEN_KEY = 'access_token';
export const COOKIE_EXPIRATION_SECONDS = 60 * 60 * 2;

/**
 * Whether the auth cookie is issued and accepted. No known client uses it.
 *
 * To be solved before enabling it:
 * - JwtCookieGuard has to check the account and its roles again when it renews the cookie,
 *   and limit the total length of a session.
 * - CombinedAuthGuard has to check a Bearer token before the cookie,
 *   so that a leftover cookie does not decide who the request runs as.
 * - JwtCookieStrategy has to fail the request if the user profile cannot be loaded,
 *   instead of continuing without projects.
 * - CookieService has to set `secure` and `sameSite`.
 */
export const COOKIE_LOGIN_ENABLED = false;

/**
 * Utility service to create cookies after the authentication process
 * containing our application specific user details.
 */
@Injectable()
export class CookieService {
  constructor(private jwtService: JwtService) {}

  addResponseCookie(context: ExecutionContext): void {
    const request = context.switchToHttp().getRequest();
    const user = request.user as UserInfo;
    const response = context.switchToHttp().getResponse();

    const payload: CookieJwtPayload = {
      sub: user.id,
      name: user.name,
      roles: user.roles,
    };
    const jwtToken = this.jwtService.sign(payload, {
      expiresIn: COOKIE_EXPIRATION_SECONDS,
    });

    response.cookie(TOKEN_KEY, jwtToken, {
      httpOnly: true,
      expires: new Date(Date.now() + COOKIE_EXPIRATION_SECONDS * 1000),
    });
  }
}
