import { Entity, Column, CreateDateColumn, UpdateDateColumn, PrimaryColumn } from 'typeorm';
import { PSPProvider } from '../../../domain/aggregates/payment.aggregate';
import { PspOperationalConfigStatus } from '../../../domain/aggregates/psp-operational-config.aggregate';

/** Composite primary key `(psp_provider, feature)` — see the aggregate's own docblock for why a single-PSP-per-row shape doesn't fit. */
@Entity('psp_operational_configs')
export class PspOperationalConfigEntity {
  @PrimaryColumn({ name: 'psp_provider', type: 'varchar' })
  pspProvider: PSPProvider;

  @PrimaryColumn({ name: 'feature', type: 'varchar' })
  feature: string;

  @Column({ type: 'varchar', default: 'NOT_REQUESTED' })
  status: PspOperationalConfigStatus;

  @Column({ name: 'contact_reference', type: 'text', nullable: true })
  contactReference?: string;

  @Column({ type: 'text', nullable: true })
  notes?: string;

  @Column({ name: 'last_verified_at', type: 'timestamptz', nullable: true })
  lastVerifiedAt?: Date;

  @Column({ name: 'updated_by', type: 'varchar', nullable: true })
  updatedBy?: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
