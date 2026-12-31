import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import { permittedFieldsOf } from '@casl/ability/extra';
import { pick } from 'lodash';
import {
  assertPlainDbName,
  CouchdbService,
} from '../../couchdb/couchdb.service';
import {
  DocumentAbility,
  isDesignDocId,
  PermissionService,
} from '../../permissions/permission/permission.service';
import { AuditService } from '../../audit/audit.service';
import {
  AttachmentCleanupService,
  isAttachmentsDb,
} from '../../couchdb/attachment-cleanup.service';
import { UserInfo } from '../session/user-auth.dto';
import {
  DatabaseDocument,
  DocSuccess,
} from '../replication/bulk-document/couchdb-dtos/bulk-docs.dto';
import { QueryParams } from '../replication/bulk-document/couchdb-dtos/document.dto';
import { requiredAction } from '../replication/bulk-document/bulk-document.service';

/**
 * Performs single-document writes (PUT / DELETE) against CouchDB, enforcing
 * permissions and recording an audit entry for each successful write.
 *
 * Extracted from the controller so the component that performs the write also
 * triggers the audit ("the writer audits"), keeping the before-state inside
 * the service and mirroring the bulk write path.
 */
@Injectable()
export class DocumentWriteService {
  constructor(
    private readonly couchdbService: CouchdbService,
    private readonly permissionService: PermissionService,
    private readonly auditService: AuditService,
    private readonly attachmentCleanupService: AttachmentCleanupService,
  ) {}

  async putDocument(
    db: string,
    docId: string,
    document: DatabaseDocument,
    user: UserInfo,
    ifMatch?: string,
  ): Promise<DocSuccess> {
    assertPlainDbName(db);
    document._id = docId;
    if (ifMatch) {
      document._rev = ifMatch;
    }
    if (document._deleted) {
      this.assertNoAttachmentsDocDeletion(db);
    }

    const existingDoc = await this.getExistingDoc(db, docId);

    // Deep-clone the before-state NOW: applyPermissions mutates existingDoc in
    // place into the final doc, which would otherwise corrupt the audit diff.
    const beforeDoc = existingDoc ? structuredClone(existingDoc) : undefined;

    const action = requiredAction(document, existingDoc);
    // For a design doc, the permission depends on its new content.
    const docToCheck = isDesignDocId(docId)
      ? document
      : (existingDoc ?? document);
    if (
      !(await this.permissionService.isAllowedTo(action, docToCheck, user, db))
    ) {
      throw new UnauthorizedException('unauthorized', 'User is not permitted');
    }

    if (!existingDoc) {
      // Creating, or writing a deletion for a doc that is missing or already deleted
      const result = await firstValueFrom(
        this.couchdbService.put(db, document),
      );
      await this.auditService.record(
        db,
        [
          {
            newDoc: document,
            newRev: result.rev,
            operation: document._deleted ? 'delete' : 'create',
          },
        ],
        user,
      );
      return result;
    }

    // Updating, or deleting with `_deleted`

    // Clients create an attachments doc with a PUT, but then only change it one file
    // at a time through the attachment endpoint: a PUT would drop its other files.
    if (isAttachmentsDb(db)) {
      this.refuseAttachmentsDocUpdate(document);
    }

    // Field restrictions only apply to updates: they would drop `_deleted`.
    const finalDoc =
      action === 'delete'
        ? document
        : this.applyPermissions(
            this.permissionService.getAbilityFor(user),
            existingDoc,
            document,
          );
    // The merged doc has the current rev, which would hide a conflict from CouchDB.
    finalDoc._rev = document._rev;
    const result = await firstValueFrom(this.couchdbService.put(db, finalDoc));
    await this.auditService.record(
      db,
      [
        {
          existingDoc: beforeDoc,
          newDoc: finalDoc,
          newRev: result.rev,
          operation: action,
        },
      ],
      user,
    );
    if (action === 'delete') {
      await this.attachmentCleanupService.cleanupForDeletedDocs(db, [docId]);
    }
    return result;
  }

  async deleteDocument(
    db: string,
    docId: string,
    user: UserInfo,
    queryParams?: QueryParams,
  ): Promise<DocSuccess> {
    assertPlainDbName(db);
    this.assertNoAttachmentsDocDeletion(db);

    const document = await firstValueFrom(
      this.couchdbService.get(db, docId, queryParams),
    );

    if (
      !(await this.permissionService.isAllowedTo('delete', document, user, db))
    ) {
      throw new UnauthorizedException('unauthorized', 'User is not permitted');
    }

    const result: DocSuccess = await firstValueFrom(
      this.couchdbService.delete(db, docId, queryParams),
    );
    await this.auditService.record(
      db,
      [
        {
          existingDoc: document,
          newDoc: { ...document, _deleted: true },
          newRev: result.rev,
          operation: 'delete',
        },
      ],
      user,
    );
    await this.attachmentCleanupService.cleanupForDeletedDocs(db, [docId]);
    return result;
  }

  /**
   * The current doc, or `undefined` if there is none. Any other failure is passed on:
   * treating it as a missing doc would skip the checks for updating an existing one.
   */
  private async getExistingDoc(
    db: string,
    docId: string,
  ): Promise<DatabaseDocument | undefined> {
    try {
      return await firstValueFrom(this.couchdbService.get(db, docId));
    } catch (error) {
      if (
        error instanceof HttpException &&
        error.getStatus() === HttpStatus.NOT_FOUND
      ) {
        return undefined;
      }
      throw error;
    }
  }

  /** see {@link isAttachmentsDb} */
  private assertNoAttachmentsDocDeletion(db: string): void {
    if (isAttachmentsDb(db)) {
      throw new ForbiddenException(
        'forbidden',
        'Attachment documents are deleted together with their entity',
      );
    }
  }

  /**
   * An existing attachments doc is only changed one file at a time (see {@link isAttachmentsDb}).
   *
   * A write without rev is what CouchDB answers with a conflict, e.g. a client's create
   * racing another one, so it gets the same answer here.
   */
  private refuseAttachmentsDocUpdate(document: DatabaseDocument): never {
    if (!document._rev) {
      throw new HttpException(
        { error: 'conflict', reason: 'Document update conflict.' },
        HttpStatus.CONFLICT,
      );
    }
    throw new ForbiddenException(
      'forbidden',
      'Attachment documents are only changed one file at a time',
    );
  }

  /**
   * Selectively apply changed properties only if the user has permissions for
   * that specific property. Properties the user may not change are omitted (no
   * error). Caveat: for an update this mutates `oldDoc` in place.
   */
  private applyPermissions(
    userAbility: DocumentAbility,
    oldDoc: DatabaseDocument,
    newDoc: DatabaseDocument,
  ): DatabaseDocument {
    const permittedFields = permittedFieldsOf(userAbility, 'update', oldDoc, {
      fieldsFrom: (rule) => rule.fields || [],
    });
    if (permittedFields.length > 0) {
      // Updating some properties
      const updatedFields = pick(newDoc, permittedFields);
      return Object.assign(oldDoc, updatedFields);
    } else {
      // Updating whole document
      return newDoc;
    }
  }
}
