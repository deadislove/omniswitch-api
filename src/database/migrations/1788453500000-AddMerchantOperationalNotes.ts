import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMerchantOperationalNotes1788453500000 implements MigrationInterface {
  name = 'AddMerchantOperationalNotes1788453500000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "merchants" ADD "operational_notes" text`);
    await queryRunner.query(`ALTER TABLE "merchants" ADD "operational_notes_updated_by" character varying`);
    await queryRunner.query(`ALTER TABLE "merchants" ADD "operational_notes_updated_at" timestamp`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "merchants" DROP COLUMN "operational_notes_updated_at"`);
    await queryRunner.query(`ALTER TABLE "merchants" DROP COLUMN "operational_notes_updated_by"`);
    await queryRunner.query(`ALTER TABLE "merchants" DROP COLUMN "operational_notes"`);
  }
}
