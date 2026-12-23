import { AuthGuard, AuthModuleOptions } from '@nestjs/passport';
import {
  ExecutionContext,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';

/**
 * Use the {@link JwtBearerStrategy} for validation.
 */
@Injectable()
export class JwtBearerGuard extends AuthGuard('jwt-bearer') {
  constructor(@Optional() options?: AuthModuleOptions) {
    super(options);
  }

  canActivate(context: ExecutionContext): Promise<boolean> {
    return super.canActivate(context) as Promise<boolean>;
  }

  /** passport-jwt reports a failed key lookup like an invalid token, as `info` */
  handleRequest<TUser>(
    err: unknown,
    user: TUser,
    info: unknown,
    context: ExecutionContext,
    status?: unknown,
  ): TUser {
    if (info instanceof ServiceUnavailableException) {
      throw info;
    }
    return super.handleRequest(err, user, info, context, status);
  }
}
