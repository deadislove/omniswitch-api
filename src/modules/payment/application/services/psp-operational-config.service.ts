import { Injectable } from '@nestjs/common';
import { PspOperationalConfigPort } from '../../ports/outbound/psp-operational-config.port';
import {
  PspOperationalConfig,
  PspOperationalConfigStatus,
} from '../../domain/aggregates/psp-operational-config.aggregate';
import { PSPProvider } from '../../domain/aggregates/payment.aggregate';

/**
 * PSP Operational Config Service
 * Upsert-shaped on purpose — see `PspOperationalConfigPort.save()`'s own
 * comment. There's no "create" vs "update" distinction worth exposing at
 * the API layer: an operator recording that they just asked Adyen's
 * support team to enable something doesn't care whether this is the
 * first time this `(pspProvider, feature)` pair has been touched.
 */
@Injectable()
export class PspOperationalConfigService {
  constructor(private readonly configPort: PspOperationalConfigPort) {}

  async findMany(pspProvider?: PSPProvider): Promise<PspOperationalConfig[]> {
    return this.configPort.findMany(pspProvider);
  }

  async upsert(params: {
    pspProvider: PSPProvider;
    feature: string;
    status?: PspOperationalConfigStatus;
    contactReference?: string;
    notes?: string;
    lastVerifiedAt?: Date;
    updatedBy: string;
  }): Promise<PspOperationalConfig> {
    const existing = await this.configPort.findByProviderAndFeature(params.pspProvider, params.feature);
    const config =
      existing ??
      PspOperationalConfig.create({
        pspProvider: params.pspProvider,
        feature: params.feature,
      });
    config.update({
      status: params.status,
      contactReference: params.contactReference,
      notes: params.notes,
      lastVerifiedAt: params.lastVerifiedAt,
      updatedBy: params.updatedBy,
    });
    await this.configPort.save(config);
    return config;
  }
}
