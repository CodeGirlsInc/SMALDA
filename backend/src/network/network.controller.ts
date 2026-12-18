import { Controller, Get } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Controller('network')
export class NetworkController {
  constructor(private readonly configService: ConfigService) {}

  @Get()
  getNetwork() {
    return {
      network: this.configService.get<string>('STELLAR_NETWORK') || 'testnet',
      horizonUrl:
        this.configService.get<string>('STELLAR_HORIZON_URL') ||
        'https://horizon-testnet.stellar.org',
    };
  }
}
