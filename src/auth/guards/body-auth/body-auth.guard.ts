import { ExecutionContext, Injectable, Optional } from '@nestjs/common';
import { AuthGuard, AuthModuleOptions } from '@nestjs/passport';
import {
  COOKIE_LOGIN_ENABLED,
  CookieService,
} from '../../cookie/cookie.service';

/**
 * Use the {@link BodyAuthStrategy} for validation
 * and sets a user cookie if {@link COOKIE_LOGIN_ENABLED}.
 */
@Injectable()
export class BodyAuthGuard extends AuthGuard('local') {
  constructor(
    private readonly cookieService: CookieService,
    @Optional() options?: AuthModuleOptions,
  ) {
    super(options);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const canActivate = await (super.canActivate(context) as Promise<boolean>);
    if (COOKIE_LOGIN_ENABLED) {
      this.cookieService.addResponseCookie(context);
    }
    return canActivate;
  }
}
