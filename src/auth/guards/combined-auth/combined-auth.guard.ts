import {
  CanActivate,
  ExecutionContext,
  HttpException,
  Injectable,
  NestMiddleware,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { setUser } from '@sentry/node';
import { Request, Response } from 'express';
import { COOKIE_LOGIN_ENABLED, TOKEN_KEY } from '../../cookie/cookie.service';
import { ONLY_AUTHENTICATED_KEY } from '../../only-authenticated.decorator';
import { BasicAuthGuard } from '../basic-auth/basic-auth.guard';
import { JwtBearerGuard } from '../jwt-bearer/jwt-bearer.guard';
import { JwtCookieGuard } from '../jwt-cookie/jwt-cookie.guard';

/**
 * This can be used as middleware or guard.
 * It allows users to use multiple alternative authentication modes.
 * If one mode fails the system tries to fall back on other modes.
 *
 * The modes are checked in the following order and processing stops once the first one validates successfully:
 * 1. Basic - using CouchDB
 * 2. Cookie - using the JWT_SECRET env (switched off, see {@link COOKIE_LOGIN_ENABLED})
 * 3. Bearer - verified against the issuing Keycloak realm's JWKS (KEYCLOAK_ADMIN_BASE_URL / KEYCLOAK_REALM)
 *
 * A request without any credentials passes the guard as anonymous user (`undefined` user object),
 * so that public access (rules of the `_public` role) works.
 * To change this behavior and return a `401` if a user is not authenticated
 * use the `@OnlyAuthenticated()` decorator on a method or class level.
 *
 * A request that carries credentials which fail validation (e.g. an expired Bearer token)
 * always receives a `401`, also without `@OnlyAuthenticated()`:
 * answering it as anonymous user would give the client wrong data for its identity
 * (e.g. `_changes` reporting all its documents as lost permissions),
 * while a `401` tells the client to renew its session and retry.
 *
 * If credentials could not be checked (e.g. CouchDB or Keycloak is unavailable) and no other
 * credential of the request is valid, the `5xx` error of that check is returned instead of a `401`.
 *
 * The middleware always throws an exception if the request is unauthenticated.
 *
 */
@Injectable()
export class CombinedAuthGuard implements CanActivate, NestMiddleware {
  constructor(
    private basicAuthGuard: BasicAuthGuard,
    private jwtCookieGuard: JwtCookieGuard,
    private jwtBearerGuard: JwtBearerGuard,
    private reflector: Reflector,
  ) {}

  /**
   * This method is executed when used as a guard. On requests or controllers.
   * On default, the guard will pass every request without credentials and set the `user` property on the request if authenticated.
   * Requests with invalid credentials and, if the `@OnlyAuthenticated()` decorator is used, unauthenticated requests will receive an error.
   * @param context
   */
  canActivate(context: ExecutionContext): Promise<boolean> {
    const onlyAuthenticated = this.reflector.getAllAndOverride(
      ONLY_AUTHENTICATED_KEY,
      [context.getHandler(), context.getClass()],
    );
    const req = context.switchToHttp().getRequest();
    return this.authenticateViaGuards(context)
      .then((res) => {
        setUser({ username: req.user?.name });
        return res;
      })
      .catch((err) => {
        if (onlyAuthenticated) {
          throw err;
        }
        if (hasCredentials(req)) {
          clearInvalidCookie(req, context.switchToHttp().getResponse());
          throw err;
        }
        req.user = undefined;
        return true;
      });
  }

  /**
   * This method is executed when used as middleware.
   * Unauthenticated requests will receive an error.
   * @param req
   * @param res
   * @param next
   */
  use(req: Request, res: Response, next: () => void) {
    const context = {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
      }),
    } as ExecutionContext;
    return this.authenticateViaGuards(context)
      .then(() =>
        setUser({
          username: (req as Request & { user?: { name?: string } }).user?.name,
        }),
      )
      .then(() => next());
  }

  private async authenticateViaGuards(
    context: ExecutionContext,
  ): Promise<boolean> {
    let outage: unknown;
    let lastError: unknown;
    for (const guard of [
      this.basicAuthGuard,
      this.jwtCookieGuard,
      this.jwtBearerGuard,
    ]) {
      try {
        return await guard.canActivate(context);
      } catch (err) {
        lastError = err;
        if (isServerError(err)) {
          outage ??= err;
        }
      }
    }
    throw outage ?? lastError;
  }
}

/** Whether the credentials could not be checked, as opposed to being invalid. */
function isServerError(err: unknown): boolean {
  return err instanceof HttpException && err.getStatus() >= 500;
}

/**
 * Whether the request tries to authenticate at all,
 * i.e. carries an `Authorization` header or, if enabled, a (non-empty) auth cookie.
 * An empty cookie is what the logout endpoint leaves behind.
 */
function hasCredentials(req: Request): boolean {
  return (
    !!req.headers?.authorization?.trim() ||
    (COOKIE_LOGIN_ENABLED && !!req.cookies?.[TOKEN_KEY])
  );
}

/**
 * Remove a leftover auth cookie along with a `401`:
 * it is httpOnly, so the client cannot remove it itself.
 */
function clearInvalidCookie(req: Request, res: Response | undefined): void {
  if (req.cookies?.[TOKEN_KEY] && res?.clearCookie) {
    res.clearCookie(TOKEN_KEY, { httpOnly: true });
  }
}
