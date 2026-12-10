import { PspOperationalConfig } from './psp-operational-config.aggregate';

describe('PspOperationalConfig', () => {
  describe('create()', () => {
    it('defaults to NOT_REQUESTED when no status is given', () => {
      const config = PspOperationalConfig.create({
        pspProvider: 'ADYEN',
        feature: 'ACCOUNT_UPDATER_REAL_TIME',
      });

      expect(config.status).toBe('NOT_REQUESTED');
      expect(config.contactReference).toBeUndefined();
      expect(config.notes).toBeUndefined();
      expect(config.lastVerifiedAt).toBeUndefined();
      expect(config.updatedBy).toBeUndefined();
      expect(config.createdAt).toEqual(config.updatedAt);
    });

    it('accepts an explicit initial status', () => {
      const config = PspOperationalConfig.create({
        pspProvider: 'ADYEN',
        feature: 'ACCOUNT_UPDATER_REAL_TIME',
        status: 'REQUESTED',
        contactReference: 'ticket #1',
        updatedBy: 'admin-1',
      });

      expect(config.status).toBe('REQUESTED');
      expect(config.contactReference).toBe('ticket #1');
      expect(config.updatedBy).toBe('admin-1');
    });
  });

  describe('reconstitute()', () => {
    it('restores every field exactly as given, without re-deriving createdAt/updatedAt', () => {
      const createdAt = new Date('2026-01-01T00:00:00Z');
      const updatedAt = new Date('2026-02-01T00:00:00Z');
      const lastVerifiedAt = new Date('2026-01-15T00:00:00Z');

      const config = PspOperationalConfig.reconstitute({
        pspProvider: 'ADYEN',
        feature: 'ACCOUNT_UPDATER_REAL_TIME',
        status: 'ENABLED',
        contactReference: 'Adyen account manager: Jane Doe',
        notes: 'Confirmed enabled in production',
        lastVerifiedAt,
        updatedBy: 'admin-2',
        updatedAt,
        createdAt,
      });

      expect(config.pspProvider).toBe('ADYEN');
      expect(config.feature).toBe('ACCOUNT_UPDATER_REAL_TIME');
      expect(config.status).toBe('ENABLED');
      expect(config.contactReference).toBe('Adyen account manager: Jane Doe');
      expect(config.notes).toBe('Confirmed enabled in production');
      expect(config.lastVerifiedAt).toEqual(lastVerifiedAt);
      expect(config.updatedBy).toBe('admin-2');
      expect(config.updatedAt).toEqual(updatedAt);
      expect(config.createdAt).toEqual(createdAt);
    });
  });

  describe('update()', () => {
    it('is a free-form edit rather than a state machine — any status can follow any other status', () => {
      const config = PspOperationalConfig.create({
        pspProvider: 'ADYEN',
        feature: 'ACCOUNT_UPDATER_REAL_TIME',
        status: 'ENABLED',
      });

      expect(() => config.update({ status: 'REQUESTED', updatedBy: 'admin-1' })).not.toThrow();
      expect(config.status).toBe('REQUESTED');
    });

    it('only overwrites the fields actually passed, leaving the rest untouched', () => {
      const config = PspOperationalConfig.create({
        pspProvider: 'ADYEN',
        feature: 'ACCOUNT_UPDATER_REAL_TIME',
        contactReference: 'ticket #1',
        notes: 'original notes',
      });

      config.update({ status: 'ENABLED', updatedBy: 'admin-1' });

      expect(config.status).toBe('ENABLED');
      expect(config.contactReference).toBe('ticket #1');
      expect(config.notes).toBe('original notes');
    });

    it('always requires updatedBy and refreshes updatedAt on every call', async () => {
      const config = PspOperationalConfig.create({
        pspProvider: 'ADYEN',
        feature: 'ACCOUNT_UPDATER_REAL_TIME',
      });
      const originalUpdatedAt = config.updatedAt;

      await new Promise((resolve) => setTimeout(resolve, 2));
      config.update({ updatedBy: 'admin-3' });

      expect(config.updatedBy).toBe('admin-3');
      expect(config.updatedAt.getTime()).toBeGreaterThan(originalUpdatedAt.getTime());
    });

    it('does not mutate createdAt', () => {
      const config = PspOperationalConfig.create({
        pspProvider: 'ADYEN',
        feature: 'ACCOUNT_UPDATER_REAL_TIME',
      });
      const originalCreatedAt = config.createdAt;

      config.update({ status: 'ENABLED', updatedBy: 'admin-1' });

      expect(config.createdAt).toEqual(originalCreatedAt);
    });
  });
});
