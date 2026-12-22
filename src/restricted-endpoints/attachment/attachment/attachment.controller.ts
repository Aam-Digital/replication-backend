import {
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpStatus,
  Logger,
  Param,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiQuery } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { IncomingMessage } from 'http';
import { firstValueFrom } from 'rxjs';
import { AuditService } from '../../../audit/audit.service';
import { CombinedAuthGuard } from '../../../auth/guards/combined-auth/combined-auth.guard';
import { User } from '../../../auth/user.decorator';
import {
  buildCouchdbPath,
  CouchdbService,
} from '../../../couchdb/couchdb.service';
import { entityDbOf } from '../../../couchdb/attachment-cleanup.service';
import {
  Action,
  PermissionService,
} from '../../../permissions/permission/permission.service';
import { QueryParams } from '../../replication/bulk-document/couchdb-dtos/document.dto';
import { DocSuccess } from '../../replication/bulk-document/couchdb-dtos/bulk-docs.dto';
import { UserInfo } from '../../session/user-auth.dto';

/**
 * This controller handles uploading and downloading of attachments.
 * The permissions are evaluated based on the `read` or `update` permission
 * of the entity for which an attachment is saved.
 */
@UseGuards(CombinedAuthGuard)
@Controller(':db/:docId/:property')
export class AttachmentController {
  private databaseUrl: string | undefined;
  private databaseUser: string | undefined;
  private databasePassword: string | undefined;
  /**
   * This proxy allows to send authenticated requests to the real database
   */
  proxy: ReturnType<typeof createProxyMiddleware>;

  private readonly logger = new Logger(AttachmentController.name);

  /** what to do with CouchDB's response to an upload, by its request */
  private readonly uploads = new WeakMap<
    IncomingMessage,
    (proxyRes: IncomingMessage) => void
  >();

  constructor(
    private couchDB: CouchdbService,
    private permissions: PermissionService,
    private configService: ConfigService,
    private auditService: AuditService,
  ) {
    this.databaseUrl = this.configService.get<string>(
      CouchdbService.DATABASE_URL_ENV,
    );
    this.databaseUser = this.configService.get<string>(
      CouchdbService.DATABASE_USER_ENV,
    );
    this.databasePassword = this.configService.get<string>(
      CouchdbService.DATABASE_PASSWORD_ENV,
    );

    this.proxy = createProxyMiddleware({
      target: this.databaseUrl,
      secure: true,
      changeOrigin: true,
      followRedirects: false,
      xfwd: true,
      autoRewrite: true,
      on: {
        proxyReq: (proxyReq) => {
          // Removing existing cookie and overwriting header with authorized credentials
          const authHeader = Buffer.from(
            `${this.databaseUser}:${this.databasePassword}`,
          ).toString('base64');
          proxyReq.setHeader('authorization', `Basic ${authHeader}`);
          proxyReq.removeHeader('cookie');
        },
        proxyRes: (proxyRes, request) => this.uploads.get(request)?.(proxyRes),
      },
    });
  }

  /**
   * Upload an attachment using binary data if the user has `update` permissions.
   * @param db name of the attachment database (`...-attachments`)
   * @param docId ID of the doc
   * @param property on the entity where the file name is stored
   * @param params needs to include the rev of the attachment document
   * @param user which makes the request
   * @param request which holds the binary file data
   * @param response
   */
  @ApiQuery({})
  @Put()
  async createAttachment(
    @Param('db') db: string,
    @Param('docId') docId: string,
    @Param('property') property: string,
    @Query() params: Record<string, string>,
    @User() user: UserInfo,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    await this.ensurePermissions(user, 'update', db, docId);
    this.uploads.set(request, (proxyRes) =>
      this.onUploaded(proxyRes, (rev) =>
        this.auditService.recordFileChange(db, docId, property, rev, user),
      ),
    );
    this.forward(request, response, db, docId, property);
  }

  /**
   * Returns an attachment if the user has `read` permissions.
   * @param db name of the database
   * @param docId name of the attachment database (`...-attachments`)
   * @param property on the entity where the file name is stored
   * @param user which makes the request
   * @param request
   * @param response
   */
  @Get()
  async getAttachment(
    @Param('db') db: string,
    @Param('docId') docId: string,
    @Param('property') property: string,
    @User() user: UserInfo,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    await this.ensurePermissions(user, 'read', db, docId);
    this.forward(request, response, db, docId, property);
  }

  /**
   * Deletes an attachment if the user has `delete` permissions.
   * @param db name of the database
   * @param docId name of the attachment database (`...-attachments`)
   * @param property on the entity where the file name is stored
   * @param params additional params that will be forwarded
   * @param user which makes the request
   */
  @Delete()
  async deleteAttachment(
    @Param('db') db: string,
    @Param('docId') docId: string,
    @Param('property') property: string,
    @Query() params: QueryParams,
    @User() user: UserInfo,
  ) {
    await this.ensurePermissions(user, 'delete', db, docId);
    const result = await firstValueFrom(
      this.couchDB.delete(db, [docId, property], params),
    );
    await this.auditService.recordFileChange(
      db,
      docId,
      property,
      result.rev,
      user,
    );
    return result;
  }

  /**
   * Read the new revision from CouchDB's response to an upload, while the proxy
   * forwards it to the client.
   */
  private onUploaded(
    proxyRes: IncomingMessage,
    callback: (rev: string) => Promise<void>,
  ) {
    // CouchDB answers 202 if not all nodes of a cluster have stored it yet
    if (
      proxyRes.statusCode !== HttpStatus.CREATED &&
      proxyRes.statusCode !== HttpStatus.ACCEPTED
    ) {
      return;
    }
    const chunks: Buffer[] = [];
    // listen instead of iterating, which would take the data from the proxy
    proxyRes.on('data', (chunk: Buffer) => chunks.push(chunk));
    proxyRes.on('end', () => {
      try {
        const body = Buffer.concat(chunks).toString();
        void callback((JSON.parse(body) as DocSuccess).rev);
      } catch (err) {
        this.logger.error('Failed to read the response to an upload', err);
      }
    });
  }

  /**
   * Proxy the request to the attachment, with the path encoded from the
   * route params so that CouchDB resolves the same document as the
   * permission check.
   */
  private forward(
    request: Request,
    response: Response,
    db: string,
    docId: string,
    property: string,
  ) {
    const queryStart = request.url.indexOf('?');
    const query = queryStart < 0 ? '' : request.url.slice(queryStart);
    request.url = buildCouchdbPath(db, [docId, property]) + query;
    this.proxy(request, response, () => undefined);
  }

  private async ensurePermissions(
    user: UserInfo,
    action: Action,
    db: string,
    docId: string,
  ) {
    const doc = await firstValueFrom(this.couchDB.get(entityDbOf(db), docId));
    const permitted = await this.permissions.isAllowedTo(action, doc, user, db);

    if (!permitted && user) {
      throw new ForbiddenException('unauthorized', 'User is not permitted');
    } else if (!permitted && !user) {
      throw new UnauthorizedException(
        'unauthorized',
        'User is not authenticated',
      );
    }
  }
}
