import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPaymentDurbinDebitCnpInScope1788453300000 implements MigrationInterface {
  name = 'AddPaymentDurbinDebitCnpInScope1788453300000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "payments" ADD "durbin_debit_cnp_in_scope" boolean`);
    await queryRunner.query(
      `CREATE INDEX "IDX_payments_durbin_debit_cnp_in_scope" ON "payments" ("durbin_debit_cnp_in_scope")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_payments_durbin_debit_cnp_in_scope"`);
    await queryRunner.query(`ALTER TABLE "payments" DROP COLUMN "durbin_debit_cnp_in_scope"`);
  }
}
