import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreatePspOperationalConfigs1788453200000 implements MigrationInterface {
  name = 'CreatePspOperationalConfigs1788453200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "psp_operational_configs" (
        "psp_provider" varchar NOT NULL,
        "feature" varchar NOT NULL,
        "status" varchar NOT NULL DEFAULT 'NOT_REQUESTED',
        "contact_reference" text,
        "notes" text,
        "last_verified_at" timestamptz,
        "updated_by" varchar,
        "created_at" timestamp NOT NULL DEFAULT now(),
        "updated_at" timestamp NOT NULL DEFAULT now(),
        CONSTRAINT "PK_psp_operational_configs" PRIMARY KEY ("psp_provider", "feature")
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "psp_operational_configs"`);
  }
}
