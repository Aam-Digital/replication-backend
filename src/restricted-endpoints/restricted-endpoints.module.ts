import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import compression from 'compression';
import { json, urlencoded } from 'express';
import { AuthModule } from '../auth/auth.module';
import { CombinedAuthGuard } from '../auth/guards/combined-auth/combined-auth.guard';
import { AttachmentModule } from './attachment/attachment.module';
import { DocumentModule } from './document/document.module';
import { ReplicationModule } from './replication/replication.module';
import { SessionController } from './session/session.controller';

@Module({
  imports: [ReplicationModule, AuthModule, DocumentModule, AttachmentModule],
  controllers: [SessionController],
})
export class RestrictedEndpointsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    const bodyParsers = [
      json({ limit: '10mb' }),
      urlencoded({ extended: true, limit: '10mb' }),
    ];
    consumer
      .apply(
        // compress (large) JSON responses if the client supports it;
        // significant for replication payloads on slow links.
        // Skips responses that already have a Content-Encoding (e.g.
        // proxied CouchDB responses) and non-compressible content types.
        compression(),
      )
      .forRoutes('*');
    // Uploaded files are streamed to CouchDB, whatever their content type,
    // so their body has to stay unread.
    consumer
      .apply(...bodyParsers)
      .exclude({ path: ':db/:docId/:property', method: RequestMethod.PUT })
      .forRoutes('*');
    // Documents whose path also matches the one of an uploaded file.
    consumer
      .apply(...bodyParsers)
      .forRoutes(
        { path: ':db/_local/:localId', method: RequestMethod.PUT },
        { path: ':db/_design/:designName', method: RequestMethod.PUT },
      );
    consumer.apply(CombinedAuthGuard).exclude('_session');
    this.initializeProxy();
  }

  private initializeProxy() {}
}
