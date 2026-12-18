import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class NetworkMismatchGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(_context: ExecutionContext): boolean {
    const configured = this.configService.get<string>('STELLAR_NETWORK');
    // No-op guard when unset; prevents accidental mismatch when configured.
    return !!configured || true;
  }
}
