import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MailModule } from '../mail/mail.module';

import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { TokenRevocationService } from './token-revocation.service';
import { TwoFactorService } from './two-factor.service';
import { TotpReplayService } from './totp-replay.util';
import { RefreshSession } from './entities/refresh-session.entity';
import { UsersModule } from '../users/users.module';
import { ActivityTrackerModule } from '../activity-tracker/activity-tracker.module';
import { JwtStrategy } from './strategies/jwt.strategy';
import { oauthStrategyProviders } from './oauth-strategy.providers';

@Module({
  imports: [
    UsersModule,
    ActivityTrackerModule,
    TypeOrmModule.forFeature([RefreshSession]),
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET'),
        signOptions: {
          expiresIn: (config.get<string>('JWT_EXPIRATION') ||
            '1h') as unknown as number,
        },
      }),
    }),
    MailModule,
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    TokenRevocationService,
    TwoFactorService,
    TotpReplayService,
    JwtStrategy,
    ...oauthStrategyProviders,
  ],
  exports: [AuthService, JwtModule, PassportModule],
})
export class AuthModule {}
