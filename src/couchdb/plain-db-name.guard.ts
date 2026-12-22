import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { assertPlainDbName } from './attachment-cleanup.service';

/**
 * Applies {@link assertPlainDbName} to the `:db` param of every route, before
 * any permission check reads the database name.
 */
@Injectable()
export class PlainDbNameGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const db = context.switchToHttp().getRequest<Request>().params?.db;
    if (typeof db === 'string') {
      assertPlainDbName(db);
    }
    return true;
  }
}
