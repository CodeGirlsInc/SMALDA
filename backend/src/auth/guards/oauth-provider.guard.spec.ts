import { ExecutionContext, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import { OAuthProviderGuard } from './oauth-provider.guard';

function configWith(values: Record<string, string>) {
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

const context = {} as ExecutionContext;

async function buildGuard(
  provider: 'google' | 'github',
  values: Record<string, string>,
) {
  const GuardClass = OAuthProviderGuard(provider);
  const moduleRef = await Test.createTestingModule({
    providers: [
      GuardClass,
      { provide: ConfigService, useValue: configWith(values) },
    ],
  }).compile();
  const guard = moduleRef.get(GuardClass);
  // The parent AuthGuard(provider) class owns the real passport call.
  const passportCanActivate = jest
    .spyOn(Object.getPrototypeOf(GuardClass.prototype), 'canActivate')
    .mockReturnValue(true);
  return { guard, passportCanActivate };
}

describe('OAuthProviderGuard (#1728)', () => {
  it('answers 404 with a clear message when the provider is not configured', async () => {
    const { guard, passportCanActivate } = await buildGuard('google', {});
    expect(() => guard.canActivate(context)).toThrow(NotFoundException);
    expect(() => guard.canActivate(context)).toThrow(/Google sign-in is not enabled/);
    expect(() => guard.canActivate(context)).toThrow(/GOOGLE_CLIENT_ID/);
    expect(passportCanActivate).not.toHaveBeenCalled();
  });

  it('answers 404 when only half of the credentials are set', async () => {
    const { guard } = await buildGuard('github', { GITHUB_CLIENT_ID: 'id' });
    expect(() => guard.canActivate(context)).toThrow(NotFoundException);
  });

  it('defers to passport when the provider is configured', async () => {
    const { guard, passportCanActivate } = await buildGuard('github', {
      GITHUB_CLIENT_ID: 'id',
      GITHUB_CLIENT_SECRET: 'secret',
    });
    expect(guard.canActivate(context)).toBe(true);
    expect(passportCanActivate).toHaveBeenCalledTimes(1);
  });
});
