import { PSPProvider } from './payment.aggregate';

/**
 * PSP Operational Config (Aggregate)
 * A registry for PSP account-level operational/business configuration
 * that lives outside this platform's own code — things arranged through
 * a PSP's support/sales channel (e.g. Adyen's Real Time Account Updater,
 * enabled by asking Adyen's support team rather than by calling an API — see
 * `docs/business-domain/subscriptions.md`'s Account Updater section) —
 * rather than anything this platform's own adapters implement. Before
 * this existed, that kind of state had nowhere to live except tribal
 * knowledge (an email thread, a support ticket) with zero traceability
 * inside the platform. `PSPProvider` already reserves `PAYPAL`/`CHASE`
 * for PSPs with no adapter yet — this registry is built so that whichever
 * operational items *those* eventually need (their own Account-Updater
 * equivalent, or something else entirely) have a real place to go,
 * instead of this being a one-off special case for Adyen.
 *
 * `(pspProvider, feature)` is the natural key, not `pspProvider` alone —
 * a single PSP accumulates more than one operational item to track over
 * time (Account Updater today, something else tomorrow), and conflating
 * them into one row per PSP would mean overwriting one feature's status
 * every time another one changes.
 */
export type PspOperationalConfigStatus = 'NOT_REQUESTED' | 'REQUESTED' | 'ENABLED' | 'DISABLED';

export class PspOperationalConfig {
  private constructor(
    private readonly _pspProvider: PSPProvider,
    private readonly _feature: string,
    private _status: PspOperationalConfigStatus,
    private _contactReference: string | undefined,
    private _notes: string | undefined,
    private _lastVerifiedAt: Date | undefined,
    private _updatedBy: string | undefined,
    private _updatedAt: Date,
    private readonly _createdAt: Date,
  ) {}

  static create(params: {
    pspProvider: PSPProvider;
    feature: string;
    status?: PspOperationalConfigStatus;
    contactReference?: string;
    notes?: string;
    updatedBy?: string;
  }): PspOperationalConfig {
    const now = new Date();
    return new PspOperationalConfig(
      params.pspProvider,
      params.feature,
      params.status ?? 'NOT_REQUESTED',
      params.contactReference,
      params.notes,
      undefined,
      params.updatedBy,
      now,
      now,
    );
  }

  static reconstitute(params: {
    pspProvider: PSPProvider;
    feature: string;
    status: PspOperationalConfigStatus;
    contactReference?: string;
    notes?: string;
    lastVerifiedAt?: Date;
    updatedBy?: string;
    updatedAt: Date;
    createdAt: Date;
  }): PspOperationalConfig {
    return new PspOperationalConfig(
      params.pspProvider,
      params.feature,
      params.status,
      params.contactReference,
      params.notes,
      params.lastVerifiedAt,
      params.updatedBy,
      params.updatedAt,
      params.createdAt,
    );
  }

  /**
   * Record-whatever-changed, rather than a state-machine transition —
   * unlike `Dispute`'s status, there's no invalid-transition concept here
   * (an operator correcting a mistaken `ENABLED` back to `REQUESTED` is a
   * normal, legitimate edit rather than an error). `updatedBy` is mandatory —
   * same "who/when" audit posture as `MerchantEntity.sanctionsReviewedBy`/
   * `sanctionsReviewedAt`, applied here because this registry only exists
   * to answer "what's the status and who last confirmed it," and an
   * update with no attribution would defeat that purpose.
   */
  update(params: {
    status?: PspOperationalConfigStatus;
    contactReference?: string;
    notes?: string;
    lastVerifiedAt?: Date;
    updatedBy: string;
  }): void {
    if (params.status !== undefined) this._status = params.status;
    if (params.contactReference !== undefined) this._contactReference = params.contactReference;
    if (params.notes !== undefined) this._notes = params.notes;
    if (params.lastVerifiedAt !== undefined) this._lastVerifiedAt = params.lastVerifiedAt;
    this._updatedBy = params.updatedBy;
    this._updatedAt = new Date();
  }

  get pspProvider(): PSPProvider {
    return this._pspProvider;
  }
  get feature(): string {
    return this._feature;
  }
  get status(): PspOperationalConfigStatus {
    return this._status;
  }
  get contactReference(): string | undefined {
    return this._contactReference;
  }
  get notes(): string | undefined {
    return this._notes;
  }
  get lastVerifiedAt(): Date | undefined {
    return this._lastVerifiedAt;
  }
  get updatedBy(): string | undefined {
    return this._updatedBy;
  }
  get updatedAt(): Date {
    return this._updatedAt;
  }
  get createdAt(): Date {
    return this._createdAt;
  }
}
