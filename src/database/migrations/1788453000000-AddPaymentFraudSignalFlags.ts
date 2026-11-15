import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPaymentFraudSignalFlags1788453000000 implements MigrationInterface {
  name = 'AddPaymentFraudSignalFlags1788453000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "payments" ADD "fraud_signal_flags" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "payments" DROP COLUMN "fraud_signal_flags"`);
  }
}
