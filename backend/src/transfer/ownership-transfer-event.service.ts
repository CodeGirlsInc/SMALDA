import { Injectable, Logger } from '@nestjs/common';

export interface OwnershipTransferEvent {
  documentId: string;
  fromOwnerId: string;
  toOwnerId: string;
  transferredAt: string;
}

@Injectable()
export class OwnershipTransferEventService {
  private readonly logger = new Logger(OwnershipTransferEventService.name);

  record(event: OwnershipTransferEvent): void {
    this.logger.log(
      `Ownership transfer recorded for ${event.documentId}: ${event.fromOwnerId} -> ${event.toOwnerId}`,
    );
  }
}
