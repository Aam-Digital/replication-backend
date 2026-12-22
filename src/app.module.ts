import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { setUser } from '@sentry/node';
import { NextFunction, Request, Response } from 'express';
import { AdminModule } from './admin/admin.module';
import { AuthModule } from './auth/auth.module';
import { AppConfiguration } from './config/configuration';
import { CouchdbModule } from './couchdb/couchdb.module';
import { PlainDbNameGuard } from './couchdb/plain-db-name.guard';
import { RestrictedEndpointsModule } from './restricted-endpoints/restricted-endpoints.module';
import { AuditModule } from './audit/audit.module';
import { FeaturesModule } from './features/features.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: false,
      load: [AppConfiguration],
    }),
    AdminModule,
    CouchdbModule,
    AuthModule,
    AuditModule,
    FeaturesModule,
    RestrictedEndpointsModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: PlainDbNameGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply((req: Request, res: Response, next: NextFunction) => {
        // reset user before processing a request
        setUser({ username: 'unknown' });
        next();
      })
      .forRoutes('*');
  }
}
