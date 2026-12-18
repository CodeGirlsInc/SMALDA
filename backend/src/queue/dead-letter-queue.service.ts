import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { QueueService } from './queue.service';

@Injectable()
export class DeadLetterQueueService {
  private readonly logger = new Logger(DeadLetterQueueService.name);
  private readonly dlq: Queue;

  constructor(private readonly queueService: QueueService) {
    this.dlq = new Queue('document-processing-dlq', {
      connection: this.queueService.getConnectionOptions(),
    });
  }

  async moveToDeadLetter(jobId: string, reason: string): Promise<void> {
    await this.dlq.add(
      'dead-letter',
      { jobId, reason, failedAt: new Date().toISOString() },
      { removeOnComplete: 1000, removeOnFail: 1000 },
    );
    this.logger.warn(`Moved job ${jobId} to DLQ: ${reason}`);
  }
}
