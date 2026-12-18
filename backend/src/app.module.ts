import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_GUARD } from '@nestjs/core';

import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AccessLogsModule } from './access-logs/access-logs.module';
import { ActivityTrackerModule } from './activity-tracker/activity-tracker.module';
import { AuthModule } from './auth/auth.module';
import { buildWinstonModule } from './common/logger.config';
import { LoggerMiddleware } from './common/middleware/logger.middleware';
import { CorrelationIdMiddleware } from './common/correlation/correlation-id.middleware';
import { DocumentsModule } from './documents/documents.module';
import { MailModule } from './mail/mail.module';
import { QueueModule } from './queue/queue.module';
import { RiskAssessmentModule } from './risk-assessment/risk-assessment.module';
import { StellarModule } from './stellar/stellar.module';
import { UsersModule } from './users/users.module';
import { VerificationModule } from './verification/verification.module';
import { DisputeModule } from './dispute/dispute.module';
import { ExternalValidationModule } from './external-validation/external-validation.module';
import { HealthModule } from './health/health.module';
import { ConfigValidationSchema } from './config/config.validation';
import { throttlerOptions, typeOrmConnection } from './config/env-extras.util';

import { MetricsModule } from './metrics/metrics.module';
import { QueueObservabilityModule } from './queue/queue-observability.module';
import { NetworkModule } from './network/network.module';
import { TransferModule } from './transfer/transfer.module';
import { NotificationsModule } from './notifications/notifications.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: ConfigValidationSchema,
    }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRootAsync({
      useFactory: (configService: ConfigService) => ({
        type: 'postgres',
        ...typeOrmConnection((key) => configService.get<string>(key)),
        entities: [__dirname + '/**/*.entity{.ts,.js}'],
        synchronize: configService.get('NODE_ENV') !== 'production',
        migrations: [__dirname + '/migrations/*{.ts,.js}'],
        migrationsDir: __dirname + '/migrations',
        cli migrationsDir: 'dist/migrations',
        loadDependencies: true,
      }),
      inject: [ConfigService],
    }),
    ThrottlerModule.forRootAsync({
      // THROTTLE_TTL is in seconds; throttlerOptions() converts it to the
      // milliseconds @nestjs/throttler v6 expects.
      useFactory: (configService: ConfigService) =>
        throttlerOptions(
          configService.get<number>('THROTTLE_TTL'),
          configService.get<number>('THROTTLE_LIMIT'),
        ),
      inject: [ConfigService],
    }),
    buildWinstonModule(),
    AuthModule,
    UsersModule,
    DocumentsModule,
    MailModule,
    QueueModule,
    RiskAssessmentModule,
    StellarModule,
    VerificationModule,
    DisputeModule,
    ExternalValidationModule,
    HealthModule,
    AccessLogsModule,
    ActivityTrackerModule,
    MetricsModule,
    QueueObservabilityModule,
    NetworkModule,
    TransferModule,
    NotificationsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
    consumer.apply(LoggerMiddleware).forRoutes('*');
  }
}