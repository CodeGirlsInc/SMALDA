import { MigrationInterface, QueryRunner } from 'typeorm';

/** Adds the `analyzed` and `revoked` document statuses (#1752, #1760). */
export class AddDocumentStatuses1763700000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "documents_status_enum" ADD VALUE IF NOT EXISTS 'analyzed'`,
    );
    await queryRunner.query(
      `ALTER TYPE "documents_status_enum" ADD VALUE IF NOT EXISTS 'revoked'`,
    );
  }

  public async down(): Promise<void> {
    // PostgreSQL cannot remove a value from an enum type.
  }
}
