/**
 * SCRUM-96, second part (decided 7 Dec and 8 Dec 2026).
 *
 *  - "I've posted a box" on the club's page makes an Expected batch (count, day posted, tracking,
 *    note) and alerts Attila (reference and admin link only). Any Active club with an accepted
 *    agreement; at most 3 on their way. Confirming arrival makes it Collected, the turnaround
 *    counting from arrival, and emails the receipt; rejecting cancels it with a reason the club gets.
 *  SCRUM-130: announcing a box tells both contacts (no link, no token, no note).
 *  - At the visit, "Record the batch" on a confirmed pickup makes the batch (the request's turnaround)
 *    and closes the request as Picked up, in one transaction; that frees a place under the cap of 3.
 *  - Expected boxes are waiting on Attila (Orders page), sit under Submitted, aren't mirrored to
 *    HubSpot until they arrive; requests to answer are flagged on the Orders page.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { recordAcceptance, sendAgreement } from '../src/clubs/agreements.js';
import { cancelBatch, createClub, findBatch, invoiceBatch, returnBatch } from '../src/clubs/clubs.js';
import { setFulfilmentOverride } from '../src/clubs/leads.js';
import { clubLinkRequestsSettled, sendClubLink } from '../src/clubs/link.js';
import { acceptPickup, cancelPickup, collectPickup, findPickup } from '../src/clubs/pickups.js';
import { confirmArrival, MAX_EXPECTED_BOXES, rejectPostedBox, validatePosted } from '../src/clubs/posted.js';
import { CLUB_STAGES } from '../src/crm/crm.js';
import { applySetup, hubspotAdapter, hubspotClient, planSetup, portalIdOf } from '../src/crm/hubspot.js';
import { enqueueClubCrmSync, processCrm } from '../src/crm/sync.js';
import { DEFAULT_SELLER } from '../src/documents/documents.js';
import { processOutbox } from '../src/email/outbox.js';
import { ALERT_TO, type EmailMessage } from '../src/email/sender.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';
import { fakeHubSpot } from './helpers/fake-hubspot.js';

let t: TestApp;
afterEach(async () => {
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

const BILLING = 'jo@test.picklemypaddle.com';
const CONTACT = 'attila+club1@test.picklemypaddle.com';
const ALLOW = ['attila@test.picklemypaddle.com', BILLING, ALERT_TO];
const TODAY = '2026-12-08';
const seller = { ...DEFAULT_SELLER, payId: 'payments@picklemypaddle.com' };

const sendMail = async () => {
  const sent: EmailMessage[] = [];
  await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: 'https://admin.test' }, now: () => t.clock.now });
  return sent;
};
const api = async (path: string, body: unknown) => {
  const r = await t.app.request(`/api/clubs/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  await clubLinkRequestsSettled();
  return r;
};

async function club(opts: { agreement?: boolean; fulfilment?: 'local' | 'postal'; env?: Record<string, string> } = {}) {
  t = await makeApp(opts.env ? { env: opts.env } : {});
  t.clock.now = new Date('2026-12-08T01:00:00Z');
  const c = await createClub(t.db, { name: 'Inner West PC', billingName: 'Jo Treasurer', billingEmail: BILLING, billingAddress: '1 Court St\nNewtown NSW 2042', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  await t.db.query('UPDATE clubs SET contact_email = $2, contact_name = $3 WHERE id = $1', [c.id, CONTACT, 'Sam Captain']);
  await setFulfilmentOverride(t.db, c.id, opts.fulfilment ?? 'postal', t.clock.now);
  if (opts.agreement !== false) {
    await sendAgreement(t.db, { clubId: c.id, isProduction: false, now: t.clock.now });
    const v = (await t.db.query<{ version: number }>('SELECT max(version) AS version FROM club_agreements WHERE club_id = $1', [c.id])).rows[0]!.version;
    await recordAcceptance(t.db, { clubId: c.id, version: String(v), acceptedOn: TODAY, acceptedBy: 'Jo', note: '', now: t.clock.now });
  }
  await sendClubLink(t.db, c.id, { replace: false, now: t.clock.now });
  const token = (await sendMail()).map((m) => /\/club#([A-Za-z0-9_-]{43})/.exec(m.text)?.[1]).find(Boolean)!;
  return { club: c, token };
}
const BOX = { paddles: 9, postedOn: '2026-12-07', tracking: '33ABC123456', note: 'Two are for Sam.' };
const post = (token: string, over: Record<string, unknown> = {}) => api('posted', { token, ...BOX, ...over });
const refOf = async (r: Response) => ((await r.json()) as { reference: string }).reference;
type PageBody = { batches: { reference: string; status: string; statusLabel: string; expectedBackBy: string | null; collectedOn: string }[]; posting: { canPost: boolean; blockText: string | null } | null; pickups: { canRequest: boolean; requests: { reference: string; status: string; statusLabel: string; batchReference: string | null }[] } | null };
const pageOf = async (token: string) => (await (await api('page', { token })).json()) as PageBody;

describe('"I’ve posted a box"', () => {
  it('makes an Expected batch with the count, day posted and tracking; Attila’s alert has the reference and admin link only; both contacts are told (SCRUM-130)', async () => {
    const { club: c, token } = await club();
    const r = await post(token);
    expect(r.status).toBe(201);
    const reference = await refOf(r);
    expect(reference).toMatch(/^PMPB-[0-9A-Z]{5}$/);
    const b = (await findBatch(t.db, reference))!;
    expect(b).toMatchObject({ clubId: c.id, status: 'expected', method: 'post', paddleCount: 9, postedOn: '2026-12-07', inboundTracking: '33ABC123456', notes: 'From the club: Two are for Sam.' });
    const sent = await sendMail();
    expect(sent.map((m) => m.to).sort()).toEqual([ALERT_TO, BILLING, CONTACT].sort());
    const alert = sent.find((m) => m.to === ALERT_TO)!;
    expect(alert.subject).toBe(`[TEST] Box on its way: ${reference}`);
    expect(alert.text).toContain(`https://admin.test/admin/batches/${reference}`);
    expect(alert.text).not.toContain('Inner West');
    expect(alert.text).not.toContain('Sam');
    const page = await pageOf(token);
    expect(page.batches).toEqual([expect.objectContaining({ reference, status: 'expected', statusLabel: 'On its way to us', expectedBackBy: null })]);
  });

  it('the contacts’ note says what was announced and how to report a misuse, with no link, token or note text (SCRUM-130 AC2, AC3)', async () => {
    const { token } = await club();
    const reference = await refOf(await post(token));
    const sent = (await sendMail()).filter((m) => m.to !== ALERT_TO);
    expect(sent).toHaveLength(2);
    for (const m of sent) {
      expect(m.subject).toBe(`[TEST] Box ${reference} announced`);
      expect(m.text).toContain(reference);
      expect(m.text).toContain('Inner West PC');
      expect(m.text).toContain('9');
      expect(m.text).toContain('7 December 2026');
      expect(m.text).toContain('33ABC123456');
      expect(m.text).toMatch(/wasn.t you/);
      expect(m.text).not.toContain('Two are for Sam'); // the club's own note stays out
      expect(m.text).not.toMatch(/\/club#|[A-Za-z0-9_-]{43}/);
    }
  });

  it('one address for both contacts gets one note (SCRUM-130 AC1, AC2)', async () => {
    const { club: c, token } = await club();
    await t.db.query('UPDATE clubs SET contact_email = billing_email WHERE id = $1', [c.id]);
    await post(token);
    expect((await sendMail()).map((m) => m.to).sort()).toEqual([ALERT_TO, BILLING].sort());
  });

  it('a refused announcement (no agreement, too many on their way) sends nothing (SCRUM-130 AC7)', async () => {
    const { token } = await club({ agreement: false });
    expect((await post(token)).status).toBe(409);
    expect(await sendMail()).toEqual([]);
  });

  it('checks the form: 1 to 500 paddles, posted today or in the last 14 days, a valid tracking number, a note up to 1000', () => {
    const ok = (over: Record<string, unknown>) => validatePosted({ ...BOX, ...over }, TODAY);
    expect(ok({}).ok).toBe(true);
    expect(ok({ paddles: 1 }).ok).toBe(true); // no minimum for post
    expect(ok({ paddles: 0 }).ok).toBe(false);
    expect(ok({ paddles: 501 }).ok).toBe(false);
    expect(ok({ postedOn: '2026-12-09' }).ok).toBe(false);
    expect(ok({ postedOn: '2026-11-24' }).ok).toBe(true);
    expect(ok({ postedOn: '2026-11-23' }).ok).toBe(false);
    expect(ok({ postedOn: '2026-02-30' }).ok).toBe(false);
    expect(ok({ tracking: '' })).toMatchObject({ ok: true, value: { tracking: null } });
    expect(ok({ tracking: 'AB<script>' }).ok).toBe(false);
    expect(ok({ tracking: 5 }).ok).toBe(false);
    expect(ok({ note: 'x'.repeat(1001) }).ok).toBe(false);
  });

  it('needs an accepted agreement; a pickup club can post too; at most 3 on their way', async () => {
    const none = await club({ agreement: false });
    const r = await post(none.token);
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: 'agreement_needed' });
    expect((await pageOf(none.token)).posting).toMatchObject({ canPost: false, blockText: expect.stringContaining('accepted the club agreement') });
    await t.close();
    const { token } = await club({ fulfilment: 'local' });
    expect(MAX_EXPECTED_BOXES).toBe(3);
    const refs = [await refOf(await post(token)), await refOf(await post(token)), await refOf(await post(token))];
    const fourth = await post(token);
    expect(fourth.status).toBe(409);
    expect(await fourth.json()).toMatchObject({ error: 'too_many_expected' });
    await confirmArrival(t.db, { reference: refs[0]!, arrivedOn: TODAY, paddleCount: 9, turnaroundDays: 10, returnLabel: false, now: t.clock.now });
    expect((await post(token)).status).toBe(201);
  });

  it('confirming arrival: Collected on the day it arrived, the real count, the turnaround from arrival, the return label; the receipt goes to the contacts', async () => {
    const { token } = await club();
    const reference = await refOf(await post(token));
    await sendMail();
    const arrive = (over: Partial<Parameters<typeof confirmArrival>[1]>) => confirmArrival(t.db, { reference, arrivedOn: TODAY, paddleCount: 8, turnaroundDays: 12, returnLabel: true, now: t.clock.now, ...over });
    await expect(arrive({ arrivedOn: '2026-12-06' })).rejects.toMatchObject({ code: 'before_posting' });
    await expect(arrive({ arrivedOn: '2026-12-09' })).rejects.toMatchObject({ code: 'future_date' });
    await expect(arrive({ paddleCount: 0 })).rejects.toMatchObject({ code: 'bad_count' });
    await expect(arrive({ turnaroundDays: 66 })).rejects.toMatchObject({ code: 'turnaround_invalid' });
    await arrive({});
    const b = (await findBatch(t.db, reference))!;
    expect(b).toMatchObject({ status: 'collected', collectedOn: TODAY, paddleCount: 8, turnaroundDays: 12, returnLabel: true, postedOn: '2026-12-07' });
    const sent = await sendMail();
    expect(sent.map((m) => m.to).sort()).toEqual([BILLING, CONTACT].sort());
    expect(sent[0]!.subject).toBe(`[TEST] Batch ${reference}: we’ve received your 8 paddles`);
    // 12 business days from the arrival (Tue 8 Dec), not from the posting day (which would give the 23rd).
    expect((await pageOf(token)).batches[0]).toMatchObject({ status: 'collected', expectedBackBy: '2026-12-24' });
    await expect(arrive({})).rejects.toMatchObject({ code: 'not_expected' });
    // Once it has arrived, it can't be rejected as a box (it is a batch now).
    await expect(rejectPostedBox(t.db, { reference, reason: 'Never came', now: t.clock.now })).rejects.toMatchObject({ code: 'not_expected' });
    expect((await findBatch(t.db, reference))!.status).toBe('collected');
  });

  it('rejecting: a reason is needed; the batch is cancelled and the contacts are emailed the reason; it leaves the club page', async () => {
    const { token } = await club();
    const reference = await refOf(await post(token));
    await sendMail();
    await expect(rejectPostedBox(t.db, { reference, reason: ' ', now: t.clock.now })).rejects.toMatchObject({ code: 'bad_reason' });
    await rejectPostedBox(t.db, { reference, reason: 'It hasn’t arrived after two weeks: please check the tracking.', now: t.clock.now });
    expect((await findBatch(t.db, reference))!).toMatchObject({ status: 'cancelled', cancelReason: 'It hasn’t arrived after two weeks: please check the tracking.' });
    const sent = await sendMail();
    expect(sent.map((m) => m.to).sort()).toEqual([BILLING, CONTACT].sort());
    expect(sent[0]!.subject).toBe(`[TEST] Batch ${reference}: about the box you posted`);
    expect(sent[0]!.text).toContain('TEST BOX');
    expect(sent[0]!.text).toContain('please check the tracking');
    expect(sent[0]!.text).toContain('a box of 9 paddles on Monday 7 December 2026');
    // Each contact is greeted by their own name.
    expect(sent.find((m) => m.to === BILLING)!.text).toContain('Hi Jo,');
    expect(sent.find((m) => m.to === CONTACT)!.text).toContain('Hi Sam,');
    expect((await pageOf(token)).batches).toEqual([]);
    await expect(rejectPostedBox(t.db, { reference, reason: 'again', now: t.clock.now })).rejects.toMatchObject({ code: 'not_expected' });
  });

  it('an inactive club’s box can’t be confirmed as arrived (reject it, or reactivate the club)', async () => {
    const { club: c, token } = await club();
    const reference = await refOf(await post(token));
    await t.db.query(`UPDATE clubs SET status = 'inactive' WHERE id = $1`, [c.id]);
    await expect(confirmArrival(t.db, { reference, arrivedOn: TODAY, paddleCount: 9, turnaroundDays: 10, returnLabel: false, now: t.clock.now })).rejects.toMatchObject({ code: 'club_inactive' });
    await rejectPostedBox(t.db, { reference, reason: 'The club has stopped.', now: t.clock.now });
  });

  it('an Expected box can’t be invoiced, returned or cancelled as a batch until it has arrived', async () => {
    const { token } = await club();
    const reference = await refOf(await post(token));
    await expect(invoiceBatch({ db: t.db, seller, isProduction: false, now: t.clock.now, payByCard: false }, { reference, unchangedCount: 0 })).rejects.toMatchObject({ code: 'not_collected' });
    await expect(returnBatch({ db: t.db, now: t.clock.now }, { reference, returnedOn: TODAY, unchangedCount: 9 })).rejects.toMatchObject({ code: 'not_returnable' });
    await expect(cancelBatch(t.db, reference, t.clock.now)).rejects.toMatchObject({ code: 'not_cancellable' });
  });

  it('the database refuses an Expected batch that isn’t posted or has no posting day', async () => {
    const { club: c } = await club();
    await expect(t.db.query(`INSERT INTO batches (reference, club_id, status, collected_on, paddle_count, method) VALUES ('PMPB-AAAAA', $1, 'expected', '2026-12-07', 3, 'pickup')`, [c.id])).rejects.toThrow();
    await expect(t.db.query(`INSERT INTO batches (reference, club_id, status, collected_on, paddle_count, method) VALUES ('PMPB-AAAAB', $1, 'expected', '2026-12-07', 3, 'post')`, [c.id])).rejects.toThrow();
  });
});

describe('recording a pickup’s collection', () => {
  async function confirmed() {
    const made = await club({ fulfilment: 'local' });
    const r = await api('pickup', { token: made.token, paddles: 12, days: ['2026-12-11'], windows: ['morning'], note: null });
    const reference = await refOf(r);
    await acceptPickup(t.db, { reference, pickupOn: '2026-12-11', window: '9 to 10', turnaroundDays: 15, now: t.clock.now });
    await sendMail();
    t.clock.now = new Date('2026-12-11T01:00:00Z');
    return { ...made, reference };
  }

  it('makes the batch (picked up, the request’s turnaround), closes the request as Picked up and links it; the receipt is emailed', async () => {
    const { club: c, token, reference } = await confirmed();
    const batch = await collectPickup(t.db, { reference, collectedOn: '2026-12-11', paddleCount: 11, notes: null, now: t.clock.now });
    expect(batch).toMatchObject({ clubId: c.id, method: 'pickup', status: 'collected', collectedOn: '2026-12-11', paddleCount: 11, turnaroundDays: 15 });
    expect(await findPickup(t.db, reference)).toMatchObject({ status: 'collected', batchReference: batch.reference });
    const sent = await sendMail();
    expect(sent.map((m) => m.to).sort()).toEqual([BILLING, CONTACT].sort());
    expect(sent[0]!.subject).toBe(`[TEST] Batch ${batch.reference}: we’ve picked up your 11 paddles`);
    expect((await pageOf(token)).pickups!.requests[0]).toMatchObject({ reference, status: 'collected', statusLabel: 'Picked up', batchReference: batch.reference });
  });

  it('only a confirmed pickup; a second Record or a Cancel afterwards is refused, and no second batch is made', async () => {
    const { reference } = await confirmed();
    await collectPickup(t.db, { reference, collectedOn: '2026-12-11', paddleCount: 11, notes: null, now: t.clock.now });
    await expect(collectPickup(t.db, { reference, collectedOn: '2026-12-11', paddleCount: 11, notes: null, now: t.clock.now })).rejects.toMatchObject({ code: 'not_now' });
    await expect(cancelPickup(t.db, { reference, reason: null, now: t.clock.now })).rejects.toMatchObject({ code: 'not_now' });
    expect((await t.db.query('SELECT 1 FROM batches')).rows).toHaveLength(1);
  });

  it('if the request is cancelled at the same moment, the batch is undone with it (one transaction)', async () => {
    const { reference } = await confirmed();
    // Stand-in for a Cancel landing between the check and the batch: a trigger cancels the request as the
    // batch row goes in, so the guarded update finds nothing and the whole transaction is undone.
    await t.db.query(
      `CREATE FUNCTION pmp_test_cancel() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE club_requests SET status = 'cancelled' WHERE status = 'accepted'; RETURN NEW; END $$`,
    );
    await t.db.query(`CREATE TRIGGER pmp_test_cancel AFTER INSERT ON batches FOR EACH ROW EXECUTE FUNCTION pmp_test_cancel()`);
    await expect(collectPickup(t.db, { reference, collectedOn: '2026-12-11', paddleCount: 11, notes: null, now: t.clock.now })).rejects.toMatchObject({ code: 'not_now' });
    expect((await t.db.query('SELECT 1 FROM batches')).rows).toHaveLength(0);
  });

  it('a picked-up request no longer counts toward the cap of 3', async () => {
    const { token, reference } = await confirmed();
    t.clock.now = new Date('2026-12-08T01:00:00Z');
    for (let i = 0; i < 2; i++) expect((await api('pickup', { token, paddles: 6, days: ['2026-12-14'], windows: ['evening'] })).status).toBe(201);
    expect((await api('pickup', { token, paddles: 6, days: ['2026-12-14'], windows: ['evening'] })).status).toBe(409);
    t.clock.now = new Date('2026-12-11T01:00:00Z');
    await collectPickup(t.db, { reference, collectedOn: '2026-12-11', paddleCount: 11, notes: null, now: t.clock.now });
    expect((await api('pickup', { token, paddles: 6, days: ['2026-12-16'], windows: ['evening'] })).status).toBe(201);
  });

  it('admin: Record the batch on the request page goes to the new batch', async () => {
    const { reference } = await confirmed();
    const admin = await makeAdmin(t);
    expect(await (await admin.get(`/admin/pickups/${reference}`)).text()).toContain(`action="/admin/pickups/${reference}/collect"`);
    const r = await admin.post(`/admin/pickups/${reference}/collect`, { collectedOn: '2026-12-11', paddleCount: '11', notes: '' });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toMatch(/^\/admin\/batches\/PMPB-[0-9A-Z]{5}\?done=batch_created$/);
    const bad = await admin.post(`/admin/pickups/${reference}/collect`, { collectedOn: '2026-12-11', paddleCount: '11' });
    expect(bad.status).toBe(400);
  });
});

describe('admin: Orders page, batch page, HubSpot', () => {
  it('an Expected box is waiting on Attila and listed under Submitted; pickup requests to answer are flagged', async () => {
    const { token } = await club({ fulfilment: 'local' });
    const box = await refOf(await post(token));
    await api('pickup', { token, paddles: 6, days: ['2026-12-14'], windows: ['evening'] });
    const admin = await makeAdmin(t);
    const waiting = await (await admin.get('/admin/orders')).text();
    expect(waiting).toContain(box);
    expect(waiting).toContain('data-testid="pickups-to-answer"');
    expect(waiting).toContain('1 pickup request to answer');
    expect(await (await admin.get('/admin/orders?status=submitted')).text()).toContain(box);
    expect(await (await admin.get('/admin/orders?status=in_queue')).text()).not.toContain(box);
  });

  it('the batch page of an Expected box offers Confirm arrival and Reject, not invoicing; both work from the forms', async () => {
    const { token } = await club();
    const a = await refOf(await post(token));
    const b = await refOf(await post(token));
    const admin = await makeAdmin(t);
    const page = await (await admin.get(`/admin/batches/${a}`)).text();
    expect(page).toContain(`action="/admin/batches/${a}/arrived"`);
    expect(page).toContain(`action="/admin/batches/${a}/reject-box"`);
    expect(page).not.toContain(`action="/admin/batches/${a}/invoice"`);
    const r = await admin.post(`/admin/batches/${a}/arrived`, { arrivedOn: TODAY, paddleCount: '9', turnaround: '10', returnLabel: 'yes' });
    expect(r.headers.get('location')).toBe(`/admin/batches/${a}?done=box_arrived`);
    expect((await findBatch(t.db, a))!).toMatchObject({ status: 'collected', returnLabel: true });
    expect((await admin.post(`/admin/batches/${b}/reject-box`, { reason: '' })).status).toBe(400);
    expect((await admin.post(`/admin/batches/${b}/reject-box`, { reason: 'Not agreed.' })).headers.get('location')).toBe(`/admin/batches/${b}?done=box_rejected`);
  });

  it('HubSpot: an Expected box isn’t mirrored; it becomes a deal once it has arrived', async () => {
    const { token } = await club({ env: { APP_ENV: 'staging' } });
    const hs = fakeHubSpot();
    const client = hubspotClient(['pat', 'ap1', '0'.repeat(8), '0'.repeat(4), '0'.repeat(4), '0'.repeat(4), '0'.repeat(12)].join('-'), 'https://api.hubapi.test', hs.fetch);
    await applySetup(client, await planSetup(client));
    const deps = { db: t.db, adapter: hubspotAdapter(client), portalId: () => portalIdOf(client), expectedPortalId: '111', now: () => t.clock.now };
    const reference = await refOf(await post(token));
    await processCrm(deps);
    expect(hs.deals.size).toBe(0);
    await confirmArrival(t.db, { reference, arrivedOn: TODAY, paddleCount: 9, turnaroundDays: 10, returnLabel: false, now: t.clock.now });
    await processCrm(deps);
    expect(hs.deals.size).toBe(1);
    expect(CLUB_STAGES).not.toHaveProperty('expected');
    // A rejected box never becomes a deal, even when the club syncs again later.
    const rejected = await refOf(await post(token));
    await rejectPostedBox(t.db, { reference: rejected, reason: 'Never came.', now: t.clock.now });
    await t.db.query(`UPDATE clubs SET name = 'Inner West Pickleball' WHERE status = 'active'`);
    await enqueueClubCrmSync(t.db, (await findBatch(t.db, rejected))!.clubId, t.clock.now);
    await processCrm(deps);
    expect(hs.deals.size).toBe(1);
  });
});
