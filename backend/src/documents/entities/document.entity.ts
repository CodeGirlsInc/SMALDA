import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';

export enum DocumentStatus {
  PENDING = 'pending',
  ANALYZING = 'analyzing',
  /** Low risk and ready to anchor; only a confirmed anchor makes it VERIFIED. */
  ANALYZED = 'analyzed',
  VERIFIED = 'verified',
  FLAGGED = 'flagged',
  REVOKED = 'revoked',
  REJECTED = 'rejected',
  FAILED_ANALYSIS = 'failed_analysis',
}

/** Analysis must have finished before a document can be anchored (#1755). */
export const ANCHORABLE_STATUSES: DocumentStatus[] = [
  DocumentStatus.ANALYZED,
  DocumentStatus.FLAGGED,
];

@Entity('documents')
@Index('IDX_DOCUMENT_FILE_HASH', ['ownerId', 'fileHash'], { unique: true })
@Index('IDX_DOCUMENT_COORDINATES', ['latitude', 'longitude'])
export class Document {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'owner_id' })
  ownerId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  owner: User;

  @Column()
  title: string;

  @Column({ name: 'file_path' })
  filePath: string;

  @Column({ name: 'file_hash' })
  fileHash: string;

  @Column({ name: 'file_size', type: 'int' })
  fileSize: number;

  @Column({ name: 'mime_type' })
  mimeType: string;

  @Column({
    type: 'enum',
    enum: DocumentStatus,
    default: DocumentStatus.PENDING,
  })
  status: DocumentStatus;

  @Column({ name: 'risk_score', type: 'float', nullable: true })
  riskScore?: number;

  @Column({ name: 'risk_flags', type: 'json', nullable: true })
  riskFlags?: string[];

  @Column({ name: 'archived', type: 'boolean', default: false })
  archived: boolean;

  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true })
  latitude?: number;

  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true })
  longitude?: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
