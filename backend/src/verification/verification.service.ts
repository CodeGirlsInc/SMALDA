import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import {
  VerificationRecord,
  VerificationStatus,
} from './entities/verification-record.entity';
import { DocumentsGateway } from '../documents/documents.gateway';
import { VerificationCacheService } from './verification-cache.service';

@Injectable()
export class VerificationService {
  constructor(
    @InjectRepository(VerificationRecord)
    private readonly verificationRepository: Repository<VerificationRecord>,
    private readonly documentsGateway: DocumentsGateway,
    private readonly verificationCache: VerificationCacheService,
  ) {}

  async create(payload: Partial<VerificationRecord>): Promise<VerificationRecord> {
    if (payload.status === VerificationStatus.CONFIRMED) {
      const existing = await this.verificationRepository.findOne({
        where: {
          documentId: payload.documentId,
          status: VerificationStatus.CONFIRMED,
        },
      });

      if (existing) {
        throw new ConflictException(
          'Document already has an active verification record',
        );
      }
    }

    let record: VerificationRecord;
    try {
      record = await this.verificationRepository.save(
        this.verificationRepository.create(payload),
      );
    } catch (error) {
      // Lost a race on UQ_VERIFICATION_CONFIRMED_DOCUMENT.
      if ((error as { code?: string })?.code === '23505') {
        throw new ConflictException(
          'Document already has an active verification record',
        );
      }
      throw error;
    }
    this.verificationCache.invalidateByDocument(record.documentId);
    this.documentsGateway.notifyVerificationStatusChanged(
      record.documentId,
      record.status,
      null,
    );
    return record;
  }

  findByDocument(documentId: string): Promise<VerificationRecord[]> {
    return this.verificationRepository.find({ where: { documentId } });
  }

  findLatestByDocument(documentId: string): Promise<VerificationRecord | null> {
    return this.verificationRepository.findOne({
      where: { documentId },
      order: { createdAt: 'DESC' },
    });
  }

  async updateStatus(
    id: string,
    status: VerificationStatus,
  ): Promise<VerificationRecord | null> {
    const before = await this.verificationRepository.findOne({ where: { id } });
    await this.verificationRepository.update(id, { status });
    const record = await this.verificationRepository.findOne({ where: { id } });

    if (record) {
      this.verificationCache.invalidateByDocument(record.documentId);
      this.documentsGateway.notifyVerificationStatusChanged(
        record.documentId,
        record.status,
        before?.status ?? null,
      );
    }
    return record;
  }
}
