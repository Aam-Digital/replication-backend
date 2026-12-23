import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { CouchdbService } from '../../../couchdb/couchdb.service';
import { DatabaseDocument } from '../bulk-document/couchdb-dtos/bulk-docs.dto';
import { CombinedAuthGuard } from '../../../auth/guards/combined-auth/combined-auth.guard';
import { OnlyAuthenticated } from '../../../auth/only-authenticated.decorator';

/**
 * Handle endpoints for the CouchDB replication process and bulk actions
 * which are required by PouchDB.
 *
 * Enforces permissions of the current user, filtering requests and responses
 * between the connected CouchDB server and the client.
 */
@UseGuards(CombinedAuthGuard)
@Controller()
export class InfoEndpointsController {
  constructor(private couchdbService: CouchdbService) {}

  /**
   * return information on the whole CouchDB
   * can be accessed without logging in
   */
  @Get()
  couchDBInfo() {
    return this.couchdbService.get();
  }

  /**
   * health status of the CouchDB, e.g. for uptime monitors
   * can be accessed without logging in
   */
  @Get('_up')
  up() {
    return this.couchdbService.get('_up');
  }

  /**
   * returns information about a single DB
   * can be accessed without logging in
   * @param db
   */
  @Get([':db'])
  dbInfo(@Param('db') db: string) {
    return this.couchdbService.get(db);
  }

  /**
   * Reads a local document (which are not synced)
   * @param db
   * @param localId id without the `_local/` prefix
   */
  @OnlyAuthenticated()
  @Get(':db/_local/:localId')
  getLocalDoc(@Param('db') db: string, @Param('localId') localId: string) {
    return this.couchdbService.get(db, `_local/${localId}`);
  }

  /**
   * Updated a local document
   * @param db
   * @param localId id without the `_local/` prefix
   * @param body
   */
  @OnlyAuthenticated()
  @Put(':db/_local/:localId')
  putLocalDoc(
    @Param('db') db: string,
    @Param('localId') localId: string,
    @Body() body: DatabaseDocument,
  ) {
    body._id = `_local/${localId}`;
    return this.couchdbService.put(db, body);
  }

  /**
   * Get changes for a set of revs
   * @param db
   * @param body
   */
  @OnlyAuthenticated()
  @Post(':db/_revs_diff')
  revsDiff(@Param('db') db: string, @Body() body: Record<string, unknown>) {
    return this.couchdbService.post(db, '_revs_diff', body);
  }
}
