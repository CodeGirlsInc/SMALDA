import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, ConnectionOptions as RedisConnectionOptions } from 'bullmq';
import { documentProcessorJobOptions } from './document-processor-retry.config';

export interface DocumentJobData {
  documentId: string;
  requestId?: string;
}

@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  private readonly queue: Queue;
  private readonly connection: RedisConnectionOptions;
  readonly queueName = 'document-processing';

  constructor(private readonly configService: ConfigService) {
    this.connection = this.buildConnection();
    this.queue = new Queue(this.queueName, {
      connection: this.connection,
      defaultJobOptions: documentProcessorJobOptions,
    });
  }

  private buildConnection(): RedisConnectionOptions {
    const host = this.configService.get<string>('REDIS_HOST') || '127.0.0.1';
    const port = Number(this.configService.get<string>('REDIS_PORT') || '6379');
    const password =
      this.configService.get<string>('REDIS_PASSWORD') || undefined;
    return { host, port, password };
  }

  getConnectionOptions(): RedisConnectionOptions {
    return this.connection;
  }

  getQueue(): Queue {
    return this.queue;
  }

  // Deduplicated per document while a job is waiting or active (#1756). A fixed
  // jobId would also block retries for as long as a failed job is retained.
  async enqueueAnalyze(documentId: string, requestId?: string) {
    this.logger.debug(
      `Queueing analyze job for document ${documentId} (request ${requestId ?? 'none'})`,
    );
    return this.queue.add(
      'analyze',
      { documentId, requestId },
      { deduplication: { id: `analyze-${documentId}` } },
    );
  }

  async enqueueAnchor(documentId: string, requestId?: string) {
    this.logger.debug(
      `Queueing anchor job for document ${documentId} (request ${requestId ?? 'none'})`,
    );
    return this.queue.add(
      'anchor',
      { documentId, requestId },
      { deduplication: { id: `anchor-${documentId}` } },
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
