import { MigrationInterface, QueryRunner } from 'typeorm';

/** Makes the document hash unique per owner instead of globally (#1751). */
export class ScopeDocumentHashIndexToOwner1763700000002
  implements MigrationInterface
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX IF EXISTS "IDX_DOCUMENT_FILE_HASH"');
    await queryRunner.query(
      'CREATE UNIQUE INDEX "IDX_DOCUMENT_FILE_HASH" ON "documents" ("owner_id", "file_hash")',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX IF EXISTS "IDX_DOCUMENT_FILE_HASH"');
    await queryRunner.query(
      'CREATE UNIQUE INDEX "IDX_DOCUMENT_FILE_HASH" ON "documents" ("file_hash")',
    );
  }
}
