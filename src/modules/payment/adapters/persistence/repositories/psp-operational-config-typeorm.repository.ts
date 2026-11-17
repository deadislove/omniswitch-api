import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PspOperationalConfigPort } from '../../../ports/outbound/psp-operational-config.port';
import { PspOperationalConfig } from '../../../domain/aggregates/psp-operational-config.aggregate';
import { PSPProvider } from '../../../domain/aggregates/payment.aggregate';
import { PspOperationalConfigEntity } from '../entities/psp-operational-config.entity';

@Injectable()
export class PspOperationalConfigTypeOrmRepository implements PspOperationalConfigPort {
  constructor(
    @InjectRepository(PspOperationalConfigEntity)
    private readonly repo: Repository<PspOperationalConfigEntity>,
  ) {}

  async save(config: PspOperationalConfig): Promise<void> {
    const entity = new PspOperationalConfigEntity();
    entity.pspProvider = config.pspProvider;
    entity.feature = config.feature;
    entity.status = config.status;
    entity.contactReference = config.contactReference;
    entity.notes = config.notes;
    entity.lastVerifiedAt = config.lastVerifiedAt;
    entity.updatedBy = config.updatedBy;
    // save() upserts on the full composite primary key (pspProvider,
    // feature) — exactly the semantics PATCH /admin/psp-operational-config
    // needs, so the service layer doesn't have to separately branch on
    // "does this row already exist."
    await this.repo.save(entity);
  }

  async findByProviderAndFeature(pspProvider: PSPProvider, feature: string): Promise<PspOperationalConfig | null> {
    const entity = await this.repo.findOne({ where: { pspProvider, feature } });
    return entity ? this.toDomain(entity) : null;
  }

  async findMany(pspProvider?: PSPProvider): Promise<PspOperationalConfig[]> {
    const entities = await this.repo.find({
      where: pspProvider ? { pspProvider } : {},
      order: { pspProvider: 'ASC', feature: 'ASC' },
    });
    return entities.map((e) => this.toDomain(e));
  }

  private toDomain(entity: PspOperationalConfigEntity): PspOperationalConfig {
    return PspOperationalConfig.reconstitute({
      pspProvider: entity.pspProvider,
      feature: entity.feature,
      status: entity.status,
      contactReference: entity.contactReference,
      notes: entity.notes,
      lastVerifiedAt: entity.lastVerifiedAt,
      updatedBy: entity.updatedBy,
      updatedAt: entity.updatedAt,
      createdAt: entity.createdAt,
    });
  }
}
