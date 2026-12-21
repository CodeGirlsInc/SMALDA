import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { Profile as GoogleProfile } from 'passport-google-oauth20';
import { Profile as GithubProfile } from 'passport-github2';

import { AuthService, SessionContext } from './auth.service';
import { TwoFactorService } from './two-factor.service';
import { RegisterAuthDto } from './dto/register-auth.dto';
import { LoginAuthDto } from './dto/login-auth.dto';
import { RefreshAuthDto } from './dto/refresh-auth.dto';
import {
  ChangePasswordDto,
  DisableTwoFactorDto,
  TwoFactorChallengeDto,
  TwoFactorCodeDto,
} from './dto/two-factor.dto';
import { SetPasswordDto } from './dto/set-password.dto';
import {
  getFrontendUrl,
  isAllowedFrontendOrigin,
} from '../common/cors.config';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { OAuthProviderGuard } from './guards/oauth-provider.guard';
import {
  ACCESS_COOKIE_NAME,
  AuthTokens,
  REFRESH_COOKIE_NAME,
  clearAuthCookies,
  getCookieValue,
  setAuthCookies,
} from './auth-cookie';
import { User } from '../users/entities/user.entity';
import { LoginRateLimitGuard } from './login-rate-limit.guard';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly twoFactorService: TwoFactorService,
    private readonly configService: ConfigService,
  ) {}

  @Post('register')
  async register(
    @Body() dto: RegisterAuthDto,
    @Res({ passthrough: true }) response?: Response,
    @Req() request?: Request,
    @Query('token_delivery') tokenDelivery?: string,
  ) {
    this.assertTrustedBrowserRequest(request);
    const tokens = await this.authService.register(
      dto,
      this.getSessionContext(request),
    );
    return this.deliverTokens(tokens, response, tokenDelivery);
  }

  @Post('login')
  @UseGuards(LoginRateLimitGuard)
  async login(
    @Body() dto: LoginAuthDto,
    @Res({ passthrough: true }) response?: Response,
    @Req() request?: Request,
    @Query('token_delivery') tokenDelivery?: string,
  ) {
    this.assertTrustedBrowserRequest(request);
    try {
      const result = await this.authService.login(
        dto,
        this.getSessionContext(request),
      );
      // A two-factor challenge carries no tokens and must reach the client.
      if (!('access_token' in result)) return result;
      return this.deliverTokens(result, response, tokenDelivery);
    } catch (err) {
      // Record the failure so the rate-limit guard can track it (#1747).
      const recordFailure = (request as unknown as Record<string, unknown>)
        ?._recordLoginFailure as (() => void) | undefined;
      recordFailure?.();
      throw err;
    }
  }

  @Post('refresh')
  async refresh(
    @Body() dto: RefreshAuthDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response?: Response,
    @Query('token_delivery') tokenDelivery?: string,
  ) {
    this.assertTrustedBrowserRequest(request);
    const cookieRefreshToken = getCookieValue(
      request.headers.cookie,
      REFRESH_COOKIE_NAME,
    );
    const tokens = await this.authService.refreshToken(
      {
        refreshToken: cookieRefreshToken ?? dto?.refreshToken,
      },
      this.getSessionContext(request),
    );
    return this.deliverTokens(tokens, response, tokenDelivery);
  }

  @Post('logout')
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response?: Response,
  ) {
    this.assertTrustedBrowserRequest(request);
    const bearerToken = this.getBearerToken(request.headers.authorization);
    const cookieAccessToken = getCookieValue(
      request.headers.cookie,
      ACCESS_COOKIE_NAME,
    );
    const accessTokens = [
      ...new Set([bearerToken, cookieAccessToken].filter(Boolean)),
    ] as string[];
    const refreshToken = getCookieValue(
      request.headers.cookie,
      REFRESH_COOKIE_NAME,
    );

    try {
      await this.authService.logout(accessTokens, refreshToken);
    } finally {
      clearAuthCookies(response, this.configService);
    }
    return { message: 'Logged out successfully' };
  }

  @Get('me')
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard)
  me(@Req() request: Request & { user?: User }) {
    const user = request.user;
    if (!user) throw new BadRequestException('Authenticated user is required');

    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      isVerified: user.isVerified,
      preferredLanguage: user.preferredLanguage,
      twoFactorEnabled: user.twoFactorEnabled,
    };
  }

  @Get('sessions')
  @UseGuards(JwtAuthGuard)
  listSessions(@Req() request: Request & { user?: User }) {
    return this.authService.listSessions(
      request.user!.id,
      getCookieValue(request.headers.cookie, REFRESH_COOKIE_NAME),
    );
  }

  @Delete('sessions/:id')
  @UseGuards(JwtAuthGuard)
  revokeSession(
    @Req() request: Request & { user?: User },
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.authService.revokeSession(request.user!.id, id);
  }

  @Patch('change-password')
  @UseGuards(JwtAuthGuard)
  changePassword(
    @Req() request: Request & { user?: User },
    @Body() dto: ChangePasswordDto,
  ) {
    return this.authService.changePassword(
      request.user!.id,
      dto.currentPassword,
      dto.newPassword,
    );
  }

  @Post('set-password')
  @UseGuards(JwtAuthGuard)
  setPassword(
    @Req() request: Request & { user?: User },
    @Body() dto: SetPasswordDto,
  ) {
    const accessToken =
      this.getBearerToken(request.headers.authorization) ??
      getCookieValue(request.headers.cookie, ACCESS_COOKIE_NAME);
    return this.authService.setPassword(
      request.user!.id,
      dto.newPassword,
      accessToken,
    );
  }

  @Post('2fa/setup')
  @UseGuards(JwtAuthGuard)
  setupTwoFactor(@Req() request: Request & { user?: User }) {
    return this.twoFactorService.setup(request.user!);
  }

  @Post('2fa/verify')
  @UseGuards(JwtAuthGuard)
  verifyTwoFactor(
    @Req() request: Request & { user?: User },
    @Body() dto: TwoFactorCodeDto,
  ) {
    return this.twoFactorService.confirm(request.user!.id, dto.code);
  }

  @Post('2fa/challenge')
  @Throttle({ default: { limit: 5, ttl: 15 * 60 * 1000 } })
  async challengeTwoFactor(
    @Body() dto: TwoFactorChallengeDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response?: Response,
    @Query('token_delivery') tokenDelivery?: string,
  ) {
    this.assertTrustedBrowserRequest(request);
    const tokens = await this.authService.completeTwoFactorLogin(
      dto.twoFactorToken,
      dto.code,
      this.getSessionContext(request),
    );
    return this.deliverTokens(tokens, response, tokenDelivery);
  }

  @Post('2fa/disable')
  @UseGuards(JwtAuthGuard)
  disableTwoFactor(
    @Req() request: Request & { user?: User },
    @Body() dto: DisableTwoFactorDto,
  ) {
    return this.twoFactorService.disable(
      request.user!.id,
      dto.password,
      dto.code,
    );
  }

  @Get('google')
  @UseGuards(OAuthProviderGuard('google'))
  googleAuth() {
    return;
  }

  @Get('google/callback')
  @UseGuards(OAuthProviderGuard('google'))
  async googleAuthRedirect(
    @Req() req: Request & { user?: GoogleProfile },
    @Res() res: Response,
  ) {
    const profile = req.user;
    const email = profile?.emails?.find((entry) => (entry as { value: string; verified?: boolean }).verified)?.value;
    if (!email) {
      throw new BadRequestException(
        'Google account has no verified email address',
      );
    }

    const fullName = this.buildFullName([
      profile?.displayName,
      profile?.name?.givenName,
      profile?.name?.familyName,
    ]);

    const tokens = await this.authService.handleOAuthLogin(
      email,
      fullName || email,
      this.getSessionContext(req),
    );

    return this.redirectWithCookies(tokens, res);
  }

  @Get('github')
  @UseGuards(OAuthProviderGuard('github'))
  githubAuth() {
    return;
  }

  @Get('github/callback')
  @UseGuards(OAuthProviderGuard('github'))
  async githubAuthRedirect(
    @Req() req: Request & { user?: GithubProfile },
    @Res() res: Response,
  ) {
    const profile = req.user;
    const email = profile?.emails?.find((entry) => (entry as { value: string; verified?: boolean }).verified)?.value;
    if (!email) {
      throw new BadRequestException(
        'GitHub account has no verified email address',
      );
    }

    const fullName =
      this.buildFullName([
        profile?.displayName,
        profile?.username,
      ]) || email;

    const tokens = await this.authService.handleOAuthLogin(
      email,
      fullName,
      this.getSessionContext(req),
    );

    return this.redirectWithCookies(tokens, res);
  }

  /**
   * Sets the httpOnly auth cookies. `?token_delivery=cookie` keeps the raw
   * tokens out of the response body (#1749). It is opt-in because the web
   * client still reads the tokens from the body.
   */
  private deliverTokens(
    tokens: AuthTokens,
    response: Response | undefined,
    tokenDelivery?: string,
  ): AuthTokens | { authenticated: true } {
    setAuthCookies(response, tokens, this.configService);
    return tokenDelivery === 'cookie' ? { authenticated: true } : tokens;
  }

  private redirectWithCookies(tokens: AuthTokens, res: Response) {
    setAuthCookies(res, tokens, this.configService);
    const redirectUrl = new URL(getFrontendUrl(this.configService));
    const basePath = redirectUrl.pathname.replace(/\/+$/, '');
    redirectUrl.pathname = `${basePath}/auth/oauth/callback`;
    redirectUrl.search = '';
    // No token in the URL (#1647): the httpOnly cookies set above carry the
    // session, and the callback page confirms it with GET /auth/me.
    redirectUrl.hash = '';
    return res.redirect(redirectUrl.toString());
  }

  private getSessionContext(request?: Request): SessionContext {
    return {
      userAgent: request?.headers['user-agent'],
      ipAddress: request?.ip,
    };
  }

  private assertTrustedBrowserRequest(request?: Request): void {
    if (!request) return;

    if (request.headers['sec-fetch-site'] === 'cross-site') {
      throw new ForbiddenException('Request origin is not allowed');
    }

    const origin = request.headers.origin;
    if (origin) {
      if (!isAllowedFrontendOrigin(this.configService, origin)) {
        throw new ForbiddenException('Request origin is not allowed');
      }
      return;
    }

    const referer = request.headers.referer;
    if (!referer) {
      if (request.headers.cookie) {
        throw new ForbiddenException('Request origin is not allowed');
      }
      return;
    }

    try {
      if (!isAllowedFrontendOrigin(this.configService, new URL(referer).origin)) {
        throw new ForbiddenException('Request origin is not allowed');
      }
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      throw new ForbiddenException('Request origin is not allowed');
    }
  }

  private getBearerToken(header: string | undefined): string | undefined {
    const match = header?.match(/^Bearer\s+(.+)$/i);
    return match?.[1]?.trim() || undefined;
  }

  private buildFullName(parts: (string | undefined)[]) {
    return parts
      .map((part) => part?.trim())
      .filter(Boolean)
      .join(' ');
  }
  @Get('verify-email')
  async verifyEmail(@Query('token') token: string) {
    await this.authService.verifyEmail(token);
    return { message: 'Email verified successfully' };
  }

  @Post('resend-verification')
  @Throttle({ default: { limit: 5, ttl: 15 * 60 * 1000 } })
  async resendVerification(@Body() body: { email: string }) {
    await this.authService.resendVerification(body.email);
    return { message: 'Verification email sent' };
  }

  @Post('forgot-password')
  @Throttle({ default: { limit: 5, ttl: 15 * 60 * 1000 } })
  async forgotPassword(@Body() body: { email: string }) {
    await this.authService.forgotPassword(body.email);
    return { message: 'If the email exists, a reset link has been sent' };
  }

  @Post('reset-password')
  @Throttle({ default: { limit: 5, ttl: 15 * 60 * 1000 } })
  async resetPassword(@Body() body: { token: string; password: string }) {
    await this.authService.resetPassword(body.token, body.password);
    return { message: 'Password reset successfully' };
  }
}