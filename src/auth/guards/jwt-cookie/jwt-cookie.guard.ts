import { AuthGuard, AuthModuleOptions } from '@nestjs/passport';
import {
  ExecutionContext,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import {
  COOKIE_LOGIN_ENABLED,
  CookieService,
} from '../../cookie/cookie.service';

/**
 * Use the {@link JwtCookieStrategy} for validation and sets a new user cookie.
 * Rejects every cookie unless {@link COOKIE_LOGIN_ENABLED}.
 */
@Injectable()
export class JwtCookieGuard extends AuthGuard('jwt-cookie') {
  constructor(
    private readonly cookieService: CookieService,
    @Optional() options?: AuthModuleOptions,
  ) {
    super(options);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!COOKIE_LOGIN_ENABLED) {
      throw new UnauthorizedException();
    }
    const res = await (super.canActivate(context) as Promise<boolean>);
    // Renew cookie after every request (see the open points at COOKIE_LOGIN_ENABLED)
    this.cookieService.addResponseCookie(context);
    return res;
  }
}
