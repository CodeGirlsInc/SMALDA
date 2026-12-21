import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';

import { UsersService } from '../users/users.service';
import { RegisterAuthDto } from './dto/register-auth.dto';
import { LoginAuthDto } from './dto/login-auth.dto';
import { RefreshAuthDto } from './dto/refresh-auth.dto';
import { JwtPayload } from './interfaces/jwt-payload.interface';
import { User, UserRole } from '../users/entities/user.entity';
import { RefreshSession } from './entities/refresh-session.entity';
import { TwoFactorService } from './two-factor.service';
import { TokenRevocationService } from './token-revocation.service';
import { ActivityTrackerService } from '../activity-tracker/activity-tracker.service';
import { MailService } from '../mail/mail.service';
import { durationMilliseconds } from './auth-cookie';

const RECENT_LOGIN_WINDOW_SECONDS = 15 * 60;
/** Reusing a refresh token this soon after rotation is not treated as theft. */
const REFRESH_REUSE_GRACE_MS = 10_000;

type EmailTokenType = 'password_reset' | 'email_verification';

const EMAIL_TOKEN_TTL_SECONDS: Record<EmailTokenType, number> = {
  password_reset: 30 * 60,
  email_verification: 24 * 60 * 60,
};

export interface SessionContext {
  userAgent?: string;
  ipAddress?: string;
}

export interface TwoFactorRequired {
  requiresTwoFactor: true;
  twoFactorToken: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly usersService: UsersService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    @InjectRepository(RefreshSession)
    private readonly sessionsRepository: Repository<RefreshSession>,
    private readonly twoFactorService: TwoFactorService,
    private readonly tokenRevocationService: TokenRevocationService,
    private readonly activityTracker: ActivityTrackerService,
    private readonly mailService: MailService,
  ) {}

  async register(dto: RegisterAuthDto, context?: SessionContext) {
    const existing = await this.usersService.findByEmail(dto.email);
    if (existing) {
      throw new ConflictException('Email already registered');
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);
    const user = await this.usersService.create({
      email: dto.email,
      passwordHash,
      fullName: dto.fullName,
      role: UserRole.USER,
      isVerified: false,
    });

    this.sendInBackground(() => this.mailVerificationLink(user));
    return this.issueTokens(user, context);
  }

  async login(
    dto: LoginAuthDto,
    context?: SessionContext,
  ): Promise<{ access_token: string; refresh_token: string } | TwoFactorRequired> {
    const user = await this.validateCredentials(dto.email, dto.password);

    if (user.twoFactorEnabled) {
      return {
        requiresTwoFactor: true,
        twoFactorToken: await this.generateTwoFactorToken(user),
      };
    }

    return this.issueTokens(user, context);
  }

  async completeTwoFactorLogin(
    twoFactorToken: string,
    code: string,
    context?: SessionContext,
  ) {
    let payload: { sub: string; purpose?: string };
    try {
      payload = await this.jwtService.verifyAsync(twoFactorToken);
    } catch {
      throw new UnauthorizedException('Invalid two-factor token');
    }

    if (payload.purpose !== '2fa') {
      throw new UnauthorizedException('Invalid two-factor token');
    }

    const user = await this.usersService.findById(payload.sub);
    if (!user) {
      throw new UnauthorizedException('Invalid two-factor token');
    }

    await this.twoFactorService.challenge(user.id, code);
    return this.issueTokens(user, context);
  }

  async handleOAuthLogin(
    email: string,
    fullName?: string,
    context?: SessionContext,
  ) {
    if (!email) {
      throw new BadRequestException(
        'Email is required from the OAuth provider',
      );
    }

    let user = await this.usersService.findByEmail(email);
    if (user) {
      if (user.passwordHash) {
        throw new ConflictException(
          'An account with this email already exists. Please log in with your password.',
        );
      }
    } else {
      user = await this.usersService.create({
        email,
        fullName: fullName || email,
        passwordHash: null,
        role: UserRole.USER,
        isVerified: true,
      });
    }

    return this.issueTokens(user, context);
  }

  async refreshToken(dto: RefreshAuthDto, context?: SessionContext) {
    const refreshToken = dto?.refreshToken?.trim();
    if (!refreshToken) {
      throw new BadRequestException('Refresh token is required');
    }

    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(
        refreshToken,
        {
          secret: this.getRefreshSecret(),
        },
      );

      if (await this.tokenRevocationService.isRevoked(payload.jti)) {
        // Only rotated or logged-out tokens are blacklisted by jti, so this
        // token was already spent and is being replayed (#1746).
        await this.handleRefreshTokenReuse(payload);
        throw new UnauthorizedException('Invalid refresh token');
      }

      const user = await this.usersService.findById(payload.sub);
      if (!user) {
        throw new UnauthorizedException('Invalid refresh token');
      }

      if (payload.sid) {
        // Atomically revoke the session: only succeed when the session is
        // currently active (revoked_at IS NULL).  Two concurrent requests with
        // the same token will race; at most one will see affected rows > 0.
        // (#1746)
        const result = await this.sessionsRepository
          .createQueryBuilder()
          .update()
          .set({ revokedAt: new Date() })
          .where('id = :id AND user_id = :userId AND revoked_at IS NULL', {
            id: payload.sid,
            userId: user.id,
          })
          .execute();

        if (!result.affected || result.affected === 0) {
          // Either a concurrent refresh won the race, or the session was
          // revoked by the user (session list, password change). Neither is
          // token theft, so the user's other sessions are left alone.
          throw new UnauthorizedException('Invalid refresh token');
        }
      }

      await this.revokeRefreshToken(payload);
      return this.issueTokens(user, context);
    } catch (err) {
      if (
        err instanceof UnauthorizedException ||
        err instanceof BadRequestException
      ) {
        throw err;
      }
      throw new UnauthorizedException('Invalid refresh token');
    }
  }

  /**
   * Revokes all of the user's sessions when a spent refresh token is replayed.
   * A token spent moments ago is most likely a second browser tab refreshing
   * with the same cookie, so within the grace period it is only rejected.
   */
  private async handleRefreshTokenReuse(payload: JwtPayload): Promise<void> {
    if (!payload.sid) return;

    const session = await this.sessionsRepository.findOne({
      where: { id: payload.sid, userId: payload.sub },
    });
    const revokedAt = session?.revokedAt;
    if (
      revokedAt &&
      Date.now() - new Date(revokedAt).getTime() < REFRESH_REUSE_GRACE_MS
    ) {
      return;
    }

    await this.revokeAllUserSessions(payload.sub);
    await this.invalidateUserAccessTokens(payload.sub);
  }

  /** Revokes every session belonging to a user. */
  private async revokeAllUserSessions(userId: string): Promise<void> {
    await this.sessionsRepository.update(
      { userId },
      { revokedAt: new Date() },
    );
  }

  async logout(
    accessTokenOrTokens?: string | string[],
    refreshToken?: string,
  ): Promise<void> {
    const accessTokens = Array.isArray(accessTokenOrTokens)
      ? accessTokenOrTokens
      : accessTokenOrTokens
        ? [accessTokenOrTokens]
        : [];
    const distinctAccessTokens = [...new Set(accessTokens.filter(Boolean))];

    // No allSettled here: a failed revocation must surface instead of
    // silently leaving a token usable.
    await Promise.all(
      distinctAccessTokens.map((token) => this.blacklistAccessToken(token)),
    );
    if (refreshToken) {
      await this.revokeRefreshTokenFromToken(refreshToken);
    }
  }

  async isTokenBlacklisted(
    jti?: string,
    subject?: { userId: string; issuedAt?: number },
  ): Promise<boolean> {
    if (await this.tokenRevocationService.isRevoked(jti)) return true;
    if (!subject?.issuedAt) return false;
    return this.tokenRevocationService.isUserRevoked(
      subject.userId,
      subject.issuedAt,
    );
  }

  /** Active sessions; `current` marks the one the refresh token belongs to. */
  async listSessions(
    userId: string,
    refreshToken?: string,
  ): Promise<(RefreshSession & { current: boolean })[]> {
    const sessions = await this.sessionsRepository.find({
      where: { userId, revokedAt: IsNull() },
      order: { createdAt: 'DESC' },
    });
    const currentId = await this.getSessionId(refreshToken);
    return sessions.map((session) => ({
      ...session,
      current: session.id === currentId,
    }));
  }

  private async getSessionId(
    refreshToken?: string,
  ): Promise<string | undefined> {
    if (!refreshToken) return undefined;
    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(
        refreshToken,
        { secret: this.getRefreshSecret() },
      );
      return payload.sid;
    } catch {
      return undefined;
    }
  }

  async revokeSession(
    userId: string,
    sessionId: string,
  ): Promise<{ message: string }> {
    const session = await this.sessionsRepository.findOne({
      where: { id: sessionId, userId },
    });
    if (!session) {
      throw new NotFoundException('Session not found');
    }

    if (!session.revokedAt) {
      session.revokedAt = new Date();
      await this.sessionsRepository.save(session);
    }

    return { message: 'Session revoked' };
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ message: string }> {
    const user = await this.usersService.findById(userId);
    if (!user?.passwordHash) {
      throw new BadRequestException('Password is not set for this account');
    }

    const passwordMatches = await bcrypt.compare(
      currentPassword,
      user.passwordHash,
    );
    if (!passwordMatches) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await this.usersService.update(userId, { passwordHash });
    await this.sessionsRepository.update(
      { userId },
      { revokedAt: new Date() },
    );
    await this.invalidateUserAccessTokens(userId);

    return { message: 'Password changed. Please sign in again.' };
  }

  async setPassword(
    userId: string,
    newPassword: string,
    accessToken?: string,
  ): Promise<{ message: string }> {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new UnauthorizedException('Authenticated user is required');
    }
    if (user.passwordHash) {
      throw new ConflictException('Password is already set for this account');
    }
    if (!accessToken) {
      throw new UnauthorizedException(
        'A recent login is required to set a password',
      );
    }

    let payload: JwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<JwtPayload>(accessToken);
    } catch {
      throw new UnauthorizedException(
        'A recent login is required to set a password',
      );
    }

    const now = Math.floor(Date.now() / 1000);
    if (
      payload.sub !== userId ||
      !payload.iat ||
      payload.iat > now + 60 ||
      now - payload.iat > RECENT_LOGIN_WINDOW_SECONDS
    ) {
      throw new UnauthorizedException(
        'A recent login is required to set a password',
      );
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await this.usersService.update(userId, { passwordHash });
    await this.sessionsRepository.update(
      { userId },
      { revokedAt: new Date() },
    );

    return { message: 'Password set. Please sign in again.' };
  }

  private async issueTokens(user: User, context?: SessionContext) {
    // Record the login (covers password, 2FA and OAuth sign-ins).
    await this.activityTracker.record(user.id, 'LOGIN', {
      ip: context?.ipAddress,
    });

    const session = await this.sessionsRepository.save(
      this.sessionsRepository.create({
        userId: user.id,
        userAgent: context?.userAgent,
        ipAddress: context?.ipAddress,
      }),
    );

    const access_token = await this.generateAccessToken(user);
    const refresh_token = await this.generateRefreshToken(user, session.id);
    return { access_token, refresh_token };
  }

  private async generateTwoFactorToken(user: User) {
    return this.jwtService.signAsync(
      { sub: user.id, typ: '2fa', purpose: '2fa' },
      { expiresIn: '5m' },
    );
  }

  private async blacklistAccessToken(token: string): Promise<void> {
    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
      await this.revokePayload(payload);
    } catch {
      return;
    }
  }

  private async revokeRefreshTokenFromToken(token: string): Promise<void> {
    let payload: JwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<JwtPayload>(token, {
        secret: this.getRefreshSecret(),
      });
    } catch {
      return;
    }

    await this.revokeRefreshToken(payload);
  }

  private async revokeRefreshToken(payload: JwtPayload): Promise<void> {
    if (payload.sid) {
      await this.sessionsRepository.update(
        { id: payload.sid },
        { revokedAt: new Date() },
      );
    }

    await this.revokePayload(payload);
  }

  private async revokePayload(payload: JwtPayload): Promise<void> {
    if (!payload.jti) return;

    const ttl = this.getPayloadTtl(payload);
    if (ttl === null) return;

    await this.tokenRevocationService.revoke(payload.jti, ttl);
  }

  private getPayloadTtl(payload: JwtPayload): number | null {
    if (!payload.exp) return null;
    return payload.exp - Math.floor(Date.now() / 1000);
  }

  private async validateCredentials(email: string, password: string) {
    const user = await this.usersService.findByEmail(email);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const passwordHash = user.passwordHash;
    if (!passwordHash) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const passwordMatches = await bcrypt.compare(password, passwordHash);
    if (!passwordMatches) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return user;
  }

  private async generateAccessToken(user: User) {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      typ: 'access',
      jti: randomUUID(),
    };

    return this.jwtService.signAsync(payload);
  }

  private async generateRefreshToken(user: User, sessionId?: string) {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      typ: 'refresh',
      sid: sessionId,
      jti: randomUUID(),
    };

    return this.jwtService.signAsync(payload, {
      secret: this.getRefreshSecret(),
      expiresIn: this.getRefreshExpiration() as unknown as number,
    });
  }

  private getRefreshSecret() {
    return (
      this.configService.get<string>('JWT_REFRESH_SECRET') ??
      this.configService.get<string>('JWT_SECRET')
    );
  }

  private getRefreshExpiration() {
    return this.configService.get<string>('JWT_REFRESH_EXPIRATION') ?? '7d';
  }

  async verifyEmail(token: string) {
    const payload = await this.consumeEmailToken(token, 'email_verification');
    await this.usersService.update(payload.sub, { isVerified: true });
  }

  async resendVerification(email: string) {
    const user = await this.usersService.findByEmail(email);
    if (!user || user.isVerified) return;
    this.sendInBackground(() => this.mailVerificationLink(user));
  }

  async forgotPassword(email: string) {
    const user = await this.usersService.findByEmail(email);
    if (!user) return;
    this.sendInBackground(async () => {
      const token = await this.createEmailToken(user, 'password_reset');
      await this.mailService.sendPasswordReset(user.email, token);
    });
  }

  async resetPassword(token: string, password: string) {
    const payload = await this.consumeEmailToken(token, 'password_reset');
    const passwordHash = await bcrypt.hash(password, 12);
    await this.usersService.update(payload.sub, { passwordHash });
    // Anyone already signed in with the old password must sign in again.
    await this.sessionsRepository.update(
      { userId: payload.sub },
      { revokedAt: new Date() },
    );
    await this.invalidateUserAccessTokens(payload.sub);
  }

  private async mailVerificationLink(user: User): Promise<void> {
    const token = await this.createEmailToken(user, 'email_verification');
    await this.mailService.sendVerificationEmail(user.email, token);
  }

  /** Signed, expiring token for emailed links (#1738). */
  private createEmailToken(user: User, typ: EmailTokenType): Promise<string> {
    return this.jwtService.signAsync(
      { sub: user.id, typ, jti: randomUUID() },
      { expiresIn: EMAIL_TOKEN_TTL_SECONDS[typ] },
    );
  }

  /** Verifies an emailed token and burns it so it only works once. */
  private async consumeEmailToken(
    token: string,
    typ: EmailTokenType,
  ): Promise<JwtPayload> {
    let payload: JwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<JwtPayload>(token);
    } catch {
      throw new BadRequestException('Invalid or expired token');
    }
    if (
      payload.typ !== typ ||
      !payload.jti ||
      (await this.tokenRevocationService.isRevoked(payload.jti))
    ) {
      throw new BadRequestException('Invalid or expired token');
    }
    await this.revokePayload(payload);
    return payload;
  }

  /** Rejects every access token issued to the user before now. */
  private async invalidateUserAccessTokens(userId: string): Promise<void> {
    const lifetimeSeconds =
      durationMilliseconds(
        this.configService.get<string>('JWT_EXPIRATION'),
        60 * 60,
      ) / 1000;
    await this.tokenRevocationService.revokeUser(userId, lifetimeSeconds);
  }

  /**
   * Mail must not fail or delay the request: waiting for it would also reveal,
   * through response time, whether an email address is registered.
   */
  private sendInBackground(send: () => Promise<void>): void {
    void (async () => {
      try {
        await send();
      } catch (error) {
        this.logger.error(`Could not send email: ${(error as Error).message}`);
      }
    })();
  }
}
