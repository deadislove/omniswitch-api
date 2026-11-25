import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { seedMerchant, seedAdminMerchant, login, uniqueId } from './utils/seed';
import { createTestApp } from './utils/test-app';

/**
 * GET /admin/merchants/:merchantId (new), GET /admin/merchants'
 * filters/keyset-pagination (new, backward-compatible with the old
 * no-params behavior), and PATCH :merchantId/operational-notes (new) —
 * see docs/business-domain/merchants.md's "Merchant directory" section.
 */
describe('Merchant admin directory: detail lookup, filters, pagination, operational notes (e2e)', () => {
  let app: INestApplication;
  let adminToken: string;

  beforeAll(async () => {
    app = await createTestApp();
    ({ adminToken } = await seedAdminMerchant(app, uniqueId('admin')));
  });

  afterAll(async () => {
    await app.close();
  });

  function listMerchants(query = '') {
    return request(app.getHttpServer())
      .get(`/api/v1/admin/merchants${query}`)
      .set('Authorization', `Bearer ${adminToken}`);
  }

  describe('GET /admin/merchants/:merchantId', () => {
    it('returns the merchant by exact merchantId', async () => {
      const merchant = await seedMerchant(app, { merchantId: uniqueId('detail') });

      const res = await request(app.getHttpServer())
        .get(`/api/v1/admin/merchants/${merchant.merchantId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.merchantId).toBe(merchant.merchantId);
    });

    it('404s with MERCHANT_NOT_FOUND for a nonexistent merchantId', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/admin/merchants/${uniqueId('doesnotexist')}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(404);

      expect(res.body.code).toBe('MERCHANT_NOT_FOUND');
    });

    it('finds a terminated (inactive) merchant too — the bug findByMerchantId() would have had, since that hardcodes isActive: true', async () => {
      const merchant = await seedMerchant(app, { merchantId: uniqueId('terminated-detail') });
      await request(app.getHttpServer())
        .post(`/api/v1/admin/merchants/${merchant.merchantId}/terminate-for-cause`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reasonCode: '04', reason: 'e2e: exercising inactive-merchant detail lookup' })
        .expect(200);

      const res = await request(app.getHttpServer())
        .get(`/api/v1/admin/merchants/${merchant.merchantId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.merchantId).toBe(merchant.merchantId);
      expect(res.body.isActive).toBe(false);
    });
  });

  describe('GET /admin/merchants — backward compatibility (no params)', () => {
    it('with zero params, still returns every merchant unbounded (legacy behavior unchanged) — finds a freshly created one', async () => {
      const merchant = await seedMerchant(app, { merchantId: uniqueId('legacy-list') });

      const res = await listMerchants().expect(200);
      const found = res.body.find((m: any) => m.merchantId === merchant.merchantId);
      expect(found).toBeTruthy();
    });
  });

  describe('GET /admin/merchants — filters', () => {
    it('merchantId filter returns exactly that one merchant', async () => {
      const a = await seedMerchant(app, { merchantId: uniqueId('filt-a') });
      await seedMerchant(app, { merchantId: uniqueId('filt-b') });

      const res = await listMerchants(`?merchantId=${a.merchantId}`).expect(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].merchantId).toBe(a.merchantId);
    });

    it('accountType=CONNECTED excludes a PLATFORM merchant', async () => {
      const platform = await seedMerchant(app, { merchantId: uniqueId('acct-platform') });
      const connected = await seedMerchant(app, {
        merchantId: uniqueId('acct-connected'),
        accountType: 'CONNECTED',
        platformMerchantId: platform.merchantId,
      });

      const res = await listMerchants('?accountType=CONNECTED&limit=200').expect(200);
      const merchantIds = res.body.map((m: any) => m.merchantId);
      expect(merchantIds).toContain(connected.merchantId);
      expect(merchantIds).not.toContain(platform.merchantId);
    });

    it('kycStatus filter matches the default NOT_STARTED status of a freshly seeded merchant', async () => {
      const merchant = await seedMerchant(app, { merchantId: uniqueId('kyc-notstarted') });

      const res = await listMerchants(`?kycStatus=NOT_STARTED&merchantId=${merchant.merchantId}`).expect(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].kycStatus).toBe('NOT_STARTED');
    });

    it('isActive defaults to true once any filter/pagination param is set — excludes a terminated merchant', async () => {
      const merchant = await seedMerchant(app, { merchantId: uniqueId('isactive-default') });
      await request(app.getHttpServer())
        .post(`/api/v1/admin/merchants/${merchant.merchantId}/terminate-for-cause`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reasonCode: '04', reason: 'e2e: isActive default filter test' })
        .expect(200);

      const res = await listMerchants(`?merchantId=${merchant.merchantId}`).expect(200);
      expect(res.body).toHaveLength(0);
    });

    it('isActive=false includes the same terminated merchant', async () => {
      const merchant = await seedMerchant(app, { merchantId: uniqueId('isactive-false') });
      await request(app.getHttpServer())
        .post(`/api/v1/admin/merchants/${merchant.merchantId}/terminate-for-cause`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reasonCode: '04', reason: 'e2e: isActive=false override test' })
        .expect(200);

      const res = await listMerchants(`?merchantId=${merchant.merchantId}&isActive=false`).expect(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].merchantId).toBe(merchant.merchantId);
      expect(res.body[0].isActive).toBe(false);
    });
  });

  describe('GET /admin/merchants — keyset pagination on merchantId', () => {
    // `merchantId` is an exact-match filter only (no prefix/LIKE search),
    // so there's no way to scope a list query down to *just* this test's
    // own fixtures — paging through literally every merchant in the
    // shared dev DB with limit=1 would be both slow and dependent on
    // exactly how much unrelated history has accumulated. `accountType=CONNECTED`
    // is used instead: a real, meaningful filter (not a test-only
    // backdoor) that still narrows the pool to a much smaller subset —
    // only marketplace-related specs ever create CONNECTED merchants.
    it('pages through accountType=CONNECTED results in ascending merchantId order, finds all 3 seeded ones in order, no page exceeds limit', async () => {
      const platform = await seedMerchant(app, { merchantId: uniqueId('page-platform') });
      const prefix = uniqueId('pagecursor');
      const seeded = [`${prefix}_a`, `${prefix}_b`, `${prefix}_c`];
      for (const merchantId of seeded) {
        await seedMerchant(app, { merchantId, accountType: 'CONNECTED', platformMerchantId: platform.merchantId });
      }

      const pages: string[][] = [];
      let afterId: string | undefined;
      // Max page size — the dev DB accumulates CONNECTED merchants across
      // every session's marketplace-related e2e runs (thousands by now),
      // so a small limit here would need enough round trips to risk
      // tripping the burst rate limiter; this is also just what an
      // efficient real client would use anyway.
      const limit = 200;
      for (let i = 0; i < 200; i++) {
        const qs = new URLSearchParams({ accountType: 'CONNECTED', limit: String(limit) });
        if (afterId) qs.set('afterId', afterId);
        const res = await listMerchants(`?${qs.toString()}`).expect(200);
        if (res.body.length === 0) break;
        expect(res.body.length).toBeLessThanOrEqual(limit);
        pages.push(res.body.map((m: any) => m.merchantId));
        afterId = res.body[res.body.length - 1].merchantId;
        if (res.body.length < limit) break; // last page
        if (pages.flat().includes(seeded[2])) break;
      }

      const flatAscending = pages.flat();
      const positions = seeded.map((id) => flatAscending.indexOf(id));
      expect(positions.every((p) => p >= 0)).toBe(true);
      expect(positions[0]).toBeLessThan(positions[1]);
      expect(positions[1]).toBeLessThan(positions[2]);
      // No duplicate across page boundaries — a stale/incorrect cursor
      // would re-include the last row of the previous page.
      expect(new Set(flatAscending).size).toBe(flatAscending.length);
    });
  });

  describe('PATCH /admin/merchants/:merchantId/operational-notes', () => {
    it('sets notes, records who/when, and both show up on detail + list', async () => {
      const merchant = await seedMerchant(app, { merchantId: uniqueId('notes') });

      const patchRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/merchants/${merchant.merchantId}/operational-notes`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ notes: 'Primary contact: Jane Doe. Negotiated a 60-day payout hold exception.' })
        .expect(200);

      expect(patchRes.body.operationalNotes).toBe('Primary contact: Jane Doe. Negotiated a 60-day payout hold exception.');
      expect(patchRes.body.operationalNotesUpdatedBy).toBeTruthy();
      expect(patchRes.body.operationalNotesUpdatedAt).toBeTruthy();

      const detailRes = await request(app.getHttpServer())
        .get(`/api/v1/admin/merchants/${merchant.merchantId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(detailRes.body.operationalNotes).toBe(
        'Primary contact: Jane Doe. Negotiated a 60-day payout hold exception.',
      );

      const listRes = await listMerchants(`?merchantId=${merchant.merchantId}`).expect(200);
      expect(listRes.body[0].operationalNotes).toBe(
        'Primary contact: Jane Doe. Negotiated a 60-day payout hold exception.',
      );
    });

    it('replaces the previous value entirely rather than appending', async () => {
      const merchant = await seedMerchant(app, { merchantId: uniqueId('notes-replace') });

      await request(app.getHttpServer())
        .patch(`/api/v1/admin/merchants/${merchant.merchantId}/operational-notes`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ notes: 'first note' })
        .expect(200);

      const res = await request(app.getHttpServer())
        .patch(`/api/v1/admin/merchants/${merchant.merchantId}/operational-notes`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ notes: 'second note' })
        .expect(200);

      expect(res.body.operationalNotes).toBe('second note');
    });

    it('404s with MERCHANT_NOT_FOUND for a nonexistent merchantId', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/v1/admin/merchants/${uniqueId('doesnotexist')}/operational-notes`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ notes: 'irrelevant' })
        .expect(404);

      expect(res.body.code).toBe('MERCHANT_NOT_FOUND');
    });
  });

  describe('RBAC', () => {
    it('a non-ADMIN caller is rejected on the new endpoints too', async () => {
      const merchant = await seedMerchant(app, { merchantId: uniqueId('rbac') });
      const token = await login(app, merchant.apiKeyId, merchant.apiKeySecret);

      await request(app.getHttpServer())
        .get(`/api/v1/admin/merchants/${merchant.merchantId}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/admin/merchants/${merchant.merchantId}/operational-notes`)
        .set('Authorization', `Bearer ${token}`)
        .send({ notes: 'should not be allowed' })
        .expect(403);
    });
  });
});
