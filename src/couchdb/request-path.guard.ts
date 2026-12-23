import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { assertPlainDbName } from './attachment-cleanup.service';
import {
  assertAttachmentsDocumentId,
  assertDocumentId,
} from './couchdb.service';

/**
 * Checks the `:db` and `:docId` params of every route, before any permission check
 * or request to CouchDB uses them.
 *
 * `:docId` has to be a full document id. A route with a literal `_local/` or `_design/`
 * names its param differently, as the part after the prefix may start with `_`.
 * A route with a `:property` param addresses a file, so its `:docId` has to be the id
 * of an attachments document.
 */
@Injectable()
export class RequestPathGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { db, docId, property } =
      context.switchToHttp().getRequest<Request>().params ?? {};
    if (typeof db === 'string') {
      assertPlainDbName(db);
    }
    if (typeof docId === 'string') {
      if (property === undefined) {
        assertDocumentId(docId);
      } else {
        assertAttachmentsDocumentId(docId);
      }
    }
    return true;
  }
}
