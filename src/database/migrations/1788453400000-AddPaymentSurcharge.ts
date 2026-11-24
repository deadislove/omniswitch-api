import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPaymentSurcharge1788453400000 implements MigrationInterface {
  name = 'AddPaymentSurcharge1788453400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "payments" ADD "surcharge_amount_minor_units" bigint`);
    await queryRunner.query(`ALTER TABLE "payments" ADD "surcharge_disclosure_acknowledged" boolean`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "payments" DROP COLUMN "surcharge_disclosure_acknowledged"`);
    await queryRunner.query(`ALTER TABLE "payments" DROP COLUMN "surcharge_amount_minor_units"`);
  }
}
