import { PspOperationalConfig } from '../../domain/aggregates/psp-operational-config.aggregate';
import { PSPProvider } from '../../domain/aggregates/payment.aggregate';

export abstract class PspOperationalConfigPort {
  abstract save(config: PspOperationalConfig): Promise<void>;
  abstract findByProviderAndFeature(pspProvider: PSPProvider, feature: string): Promise<PspOperationalConfig | null>;
  abstract findMany(pspProvider?: PSPProvider): Promise<PspOperationalConfig[]>;
}
