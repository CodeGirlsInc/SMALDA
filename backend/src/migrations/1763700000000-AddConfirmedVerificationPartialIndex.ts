import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * #1583: replace UQ(document_id, status) with a partial unique index so only one
 * CONFIRMED record per document is enforced and FAILED/PENDING retries can insert.
 */
export class AddConfirmedVerificationPartialIndex1763700000000
  implements MigrationInterface
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "verification_records" DROP CONSTRAINT IF EXISTS "UQ_VERIFICATION_ACTIVE_DOCUMENT"',
    );
    await queryRunner.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS "UQ_VERIFICATION_CONFIRMED_DOCUMENT" ON "verification_records" ("document_id") WHERE "status" = \'confirmed\'',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'DROP INDEX IF EXISTS "UQ_VERIFICATION_CONFIRMED_DOCUMENT"',
    );
    await queryRunner.query(
      'ALTER TABLE "verification_records" ADD CONSTRAINT "UQ_VERIFICATION_ACTIVE_DOCUMENT" UNIQUE ("document_id", "status")',
    );
  }
}