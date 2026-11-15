import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddDisputePreArbitrationAndStructuredEvidence1788453100000 implements MigrationInterface {
  name = 'AddDisputePreArbitrationAndStructuredEvidence1788453100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "disputes" ADD "structured_evidence" jsonb`);
    await queryRunner.query(`ALTER TABLE "disputes" ADD "enhanced_eligibility_types" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "disputes" DROP COLUMN "enhanced_eligibility_types"`);
    await queryRunner.query(`ALTER TABLE "disputes" DROP COLUMN "structured_evidence"`);
  }
}
