/**
 * SCRUM-96 pickup requests (decided 11 Nov, 7 Dec and 8 Dec 2026).
 *
 *  AC1 From its private link an Active club with an accepted agreement, set to local pickup, asks for a
 *      pickup: at least 5 paddles (agreement 4.2), 1 to 5 days from 3 business days ahead (4.1, NSW
 *      holidays skipped), morning/afternoon/evening, a note. At most 3 open. Attila's alert has the
 *      reference and admin link only. SCRUM-130: both of the club's contacts are told a request was made
 *      (no link, no token, no note text), so a link in the wrong hands is noticed quickly.
 *  AC2 In admin: accept (date, window typed, turnaround), reject with a reason, cancel a confirmed one.
 *      The club's contacts are emailed each time and its page shows it.
 *  AC5 No accepted agreement: no pickup. Post-only clubs see why and are pointed to post.
 *  7.5 An overdue invoice shows a warning on Accept; nothing is blocked.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { recordAcceptance, sendAgreement } from '../src/clubs/agreements.js';
import { createBatch, createClub, invoiceBatch } from '../src/clubs/clubs.js';
import { setFulfilmentOverride } from '../src/clubs/leads.js';
import { clubLinkRequestsSettled, sendClubLink } from '../src/clubs/link.js';
import { acceptPickup, cancelPickup, findPickup, MAX_OPEN_REQUESTS, pickupDayRange, rejectPickup, validatePickup } from '../src/clubs/pickups.js';
import { DEFAULT_SELLER } from '../src/documents/documents.js';
import { processOutbox } from '../src/email/outbox.js';
import { ALERT_TO, type EmailMessage } from '../src/email/sender.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => {
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

const BILLING = 'jo@test.picklemypaddle.com';
const CONTACT = 'attila+club1@test.picklemypaddle.com';
const ALLOW = ['attila@test.picklemypaddle.com', BILLING, ALERT_TO];
const TODAY = '2026-12-08'; // Tue, Sydney
const EARLIEST = '2026-12-11'; // Fri: 3 business days on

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

/** An Active club set to local pickup, with agreement accepted, its link token, and both contacts. */
async function pickupClub(opts: { agreement?: boolean; fulfilment?: 'local' | 'postal' | '' } = {}) {
  t = (t as TestApp | undefined) ?? (await makeApp());
  t.clock.now = new Date('2026-12-08T01:00:00Z');
  const club = await createClub(t.db, { name: 'Inner West PC', billingName: 'Jo Treasurer', billingEmail: BILLING, billingAddress: '1 Court St\nNewtown NSW 2042', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  await t.db.query('UPDATE clubs SET contact_email = $2, contact_name = $3 WHERE id = $1', [club.id, CONTACT, 'Sam Captain']);
  if (opts.fulfilment !== '') await setFulfilmentOverride(t.db, club.id, opts.fulfilment ?? 'local', t.clock.now);
  if (opts.agreement !== false) {
    await sendAgreement(t.db, { clubId: club.id, isProduction: false, now: t.clock.now });
    const v = (await t.db.query<{ version: number }>('SELECT max(version) AS version FROM club_agreements WHERE club_id = $1', [club.id])).rows[0]!.version;
    await recordAcceptance(t.db, { clubId: club.id, version: String(v), acceptedOn: TODAY, acceptedBy: 'Jo', note: '', now: t.clock.now });
  }
  await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
  const token = (await sendMail()).map((m) => /\/club#([A-Za-z0-9_-]{43})/.exec(m.text)?.[1]).find(Boolean)!;
  return { club, token };
}
const FORM = { paddles: 12, days: [EARLIEST, '2026-12-12'], windows: ['morning', 'evening'], note: 'Courts 3 and 4, ask at the kiosk.' };
const ask = (token: string, over: Record<string, unknown> = {}) => api('pickup', { token, ...FORM, ...over });
const pageOf = async (token: string) => (await (await api('page', { token })).json()) as { pickups: { canRequest: boolean; blockText: string | null; postOnly: boolean; earliest: string; requests: { reference: string; status: string; statusLabel: string; pickupOn: string | null; pickupWindow: string | null; reason: string | null }[] } | null };

describe('AC1: the club asks for a pickup', () => {
  it('records the request, alerts Attila with the reference and admin link only, and tells both contacts (SCRUM-130)', async () => {
    const { club, token } = await pickupClub();
    const r = await ask(token);
    expect(r.status).toBe(201);
    const { reference } = (await r.json()) as { reference: string };
    expect(reference).toMatch(/^PMPR-[0-9A-Z]{5}$/);
    const p = (await findPickup(t.db, reference))!;
    expect(p).toMatchObject({ clubId: club.id, status: 'requested', paddleEstimate: 12, preferredDays: [EARLIEST, '2026-12-12'], windows: ['morning', 'evening'], note: 'Courts 3 and 4, ask at the kiosk.' });
    const sent = await sendMail();
    expect(sent.map((m) => m.to).sort()).toEqual([ALERT_TO, BILLING, CONTACT].sort());
    const alert = sent.find((m) => m.to === ALERT_TO)!;
    expect(alert.subject).toBe(`[TEST] Pickup request ${reference}`);
    expect(alert.text).toContain(`https://admin.test/admin/pickups/${reference}`);
    // No club details, note or count in the alert.
    expect(alert.text).not.toContain('Inner West');
    expect(alert.text).not.toContain('kiosk');
    expect(alert.text).not.toContain('12');
    const page = await pageOf(token);
    expect(page.pickups!.requests).toEqual([expect.objectContaining({ reference, status: 'requested', statusLabel: 'Waiting for us' })]);
  });

  it('the contacts’ note says what was asked and how to report a misuse, with no link, token or note text (SCRUM-130 AC1, AC3)', async () => {
    const { token } = await pickupClub();
    const { reference } = (await (await ask(token)).json()) as { reference: string };
    const sent = (await sendMail()).filter((m) => m.to !== ALERT_TO);
    expect(sent).toHaveLength(2);
    for (const m of sent) {
      expect(m.subject).toBe(`[TEST] Pickup request ${reference} received`);
      expect(m.text).toContain(reference);
      expect(m.text).toContain('Inner West PC');
      expect(m.text).toContain('12'); // roughly how many paddles
      expect(m.text).toContain('11 December 2026');
      expect(m.text).toContain('12 December 2026');
      expect(m.text).toMatch(/morning/i);
      expect(m.text).toMatch(/evening/i);
      expect(m.text).toMatch(/wasn.t you/);
      expect(m.text).not.toContain('kiosk'); // the club's own note stays out
      expect(m.text).not.toMatch(/\/club#|[A-Za-z0-9_-]{43}/); // no club link, no token
      expect(m.replyTo).toBeDefined();
    }
    expect(sent.find((m) => m.to === BILLING)!.text).toContain('Hi Jo');
    expect(sent.find((m) => m.to === CONTACT)!.text).toContain('Hi Sam');
  });

  it('one address for both contacts gets one note; a request that is refused sends none (SCRUM-130 AC1, AC7)', async () => {
    const { club, token } = await pickupClub();
    await t.db.query('UPDATE clubs SET contact_email = billing_email WHERE id = $1', [club.id]);
    expect((await ask(token, { paddles: 3 })).status).toBe(400); // too few paddles
    expect(await sendMail()).toEqual([]);
    expect((await ask(token)).status).toBe(201);
    expect((await sendMail()).map((m) => m.to).sort()).toEqual([ALERT_TO, BILLING].sort());
    // Three open is the cap: the fourth is refused and nothing is queued for it.
    await ask(token);
    await ask(token);
    await sendMail();
    expect((await ask(token)).status).toBe(409);
    expect(await sendMail()).toEqual([]);
  });

  it('the earliest day is 3 business days ahead, skipping weekends and NSW holidays; at most 56 days out', () => {
    expect(pickupDayRange(TODAY)).toEqual({ earliest: EARLIEST, latest: '2027-02-02' });
    // Tue 22 Dec: Wed 23, Thu 24, then Christmas, the weekend and the Boxing Day holiday (28th) don't count.
    expect(pickupDayRange('2026-12-22').earliest).toBe('2026-12-29');
    // Friday: Mon, Tue, Wed.
    expect(pickupDayRange('2026-12-04').earliest).toBe('2026-12-09');
  });

  it('checks the form: at least 5 paddles, 1 to 5 real days in range, a known window, a note up to 1000', () => {
    const ok = (over: Record<string, unknown>) => validatePickup({ ...FORM, ...over }, TODAY);
    expect(ok({}).ok).toBe(true);
    expect(ok({ paddles: 4 })).toMatchObject({ ok: false, errors: { paddles: expect.stringContaining('at least 5 paddles') } });
    expect(ok({ paddles: 5 }).ok).toBe(true);
    expect(ok({ paddles: '7' }).ok).toBe(true);
    expect(ok({ paddles: 501 })).toMatchObject({ ok: false, errors: { paddles: expect.any(String) } });
    expect(ok({ paddles: 5.5 }).ok).toBe(false);
    expect(ok({ days: [] }).ok).toBe(false);
    expect(ok({ days: ['2026-12-10'] })).toMatchObject({ ok: false, errors: { days: expect.stringContaining('3 business days') } }); // a day too soon
    expect(ok({ days: ['2027-02-03'] }).ok).toBe(false); // past the horizon
    expect(ok({ days: ['2027-02-02'] }).ok).toBe(true);
    expect(ok({ days: ['2026-02-30'] }).ok).toBe(false);
    expect(ok({ days: ['2026-12-11', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'] }).ok).toBe(false);
    expect(ok({ days: [EARLIEST, EARLIEST] })).toMatchObject({ ok: true, value: { preferredDays: [EARLIEST] } });
    expect(ok({ windows: [] }).ok).toBe(false);
    expect(ok({ windows: ['night'] }).ok).toBe(false);
    expect(ok({ windows: ['evening', 'morning'] })).toMatchObject({ ok: true, value: { windows: ['morning', 'evening'] } });
    expect(ok({ note: 'x'.repeat(1001) }).ok).toBe(false);
    expect(ok({ note: '  ' })).toMatchObject({ ok: true, value: { note: null } });
    expect(ok({ note: 'a\u0000b' })).toMatchObject({ ok: true, value: { note: 'ab' } });
    expect(ok({ note: 5 }).ok).toBe(false);
  });

  it('a form error is a 400 with the message per field, and nothing is stored', async () => {
    const { token } = await pickupClub();
    const r = await ask(token, { paddles: 3, windows: [] });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ errors: { paddles: expect.stringContaining('email us'), windows: expect.any(String) } });
    expect((await t.db.query('SELECT 1 FROM club_requests')).rows).toHaveLength(0);
  });

  it('a wrong or replaced link is a 404, the same as the page', async () => {
    await pickupClub();
    expect((await ask('A'.repeat(43))).status).toBe(404);
    expect((await ask(123 as unknown as string)).status).toBe(404);
  });

  it(`at most ${MAX_OPEN_REQUESTS} open (waiting or confirmed); a rejected one frees a place`, async () => {
    const { token } = await pickupClub();
    const refs: string[] = [];
    expect(MAX_OPEN_REQUESTS).toBe(3); // decided 8 Dec 2026
    for (let i = 0; i < 3; i++) refs.push(((await (await ask(token)).json()) as { reference: string }).reference);
    const fourth = await ask(token);
    expect(fourth.status).toBe(409);
    expect(await fourth.json()).toMatchObject({ error: 'too_many_open' });
    expect((await pageOf(token)).pickups!.canRequest).toBe(false);
    await rejectPickup(t.db, { reference: refs[0]!, reason: 'Full that week.', now: t.clock.now });
    expect((await ask(token)).status).toBe(201);
  });
});

describe('AC5 and the service area: who can ask', () => {
  it('a club that hasn’t accepted an agreement can’t ask', async () => {
    const { token } = await pickupClub({ agreement: false });
    const r = await ask(token);
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: 'agreement_needed' });
    expect((await pageOf(token)).pickups).toMatchObject({ canRequest: false, postOnly: false, blockText: expect.stringContaining('accepted the club agreement') });
  });

  it('a club set to post (or with no method yet) is pointed to post, and told to email us if just outside the area', async () => {
    for (const fulfilment of ['postal', ''] as const) {
      const { token } = await pickupClub({ fulfilment });
      const r = await ask(token);
      expect(r.status).toBe(409);
      expect(await r.json()).toMatchObject({ error: 'post_only' });
      expect((await pageOf(token)).pickups).toMatchObject({ canRequest: false, postOnly: true, blockText: expect.stringContaining('just outside the area') });
      await t.close();
      t = undefined as unknown as TestApp;
    }
  });

  it('a club made inactive can’t ask (its page says the link is no longer active)', async () => {
    const { club, token } = await pickupClub();
    await t.db.query(`UPDATE clubs SET status = 'inactive' WHERE id = $1`, [club.id]);
    expect((await ask(token)).status).toBe(409);
    expect(await (await api('page', { token })).json()).toEqual({ active: false, test: true });
  });
});

describe('AC2: Attila answers, and the club is emailed', () => {
  async function requested() {
    const made = await pickupClub();
    const { reference } = (await (await ask(made.token)).json()) as { reference: string };
    await sendMail(); // the alert
    return { ...made, reference };
  }

  it('accept: date, the window typed and the turnaround; both contacts are emailed; the page shows it confirmed', async () => {
    const { token, reference } = await requested();
    await acceptPickup(t.db, { reference, pickupOn: '2026-12-12', window: ' 9:00  to 10:30 ', turnaroundDays: 12, now: t.clock.now });
    const sent = await sendMail();
    expect(sent.map((m) => m.to).sort()).toEqual([BILLING, CONTACT].sort());
    const m = sent.find((x) => x.to === BILLING)!;
    expect(m.subject).toBe(`[TEST] Pickup ${reference} confirmed for Saturday 12 December 2026`);
    expect(m.text).toContain('TEST PICKUP');
    expect(m.text).toContain('Hi Jo,');
    expect(m.text).toContain('on Saturday 12 December 2026, 9:00 to 10:30.');
    expect(m.text).toContain('within 12 business days');
    expect(m.text).toContain('as a contact for Inner West PC');
    expect(sent.find((x) => x.to === CONTACT)!.text).toContain('Hi Sam,');
    expect((await pageOf(token)).pickups!.requests[0]).toMatchObject({ status: 'accepted', statusLabel: 'Confirmed', pickupOn: '2026-12-12', pickupWindow: '9:00 to 10:30' });
  });

  it('accept is refused for a past date, no window, a bad turnaround, or a request already answered', async () => {
    const { reference } = await requested();
    const tryAccept = (over: Partial<Parameters<typeof acceptPickup>[1]>) => acceptPickup(t.db, { reference, pickupOn: '2026-12-12', window: '9 to 10', turnaroundDays: 10, now: t.clock.now, ...over });
    await expect(tryAccept({ pickupOn: '2026-12-07' })).rejects.toMatchObject({ code: 'past_date' });
    await expect(tryAccept({ pickupOn: 'soon' })).rejects.toMatchObject({ code: 'bad_date' });
    await expect(tryAccept({ window: '  ' })).rejects.toMatchObject({ code: 'bad_window' });
    await expect(tryAccept({ window: 'x'.repeat(61) })).rejects.toMatchObject({ code: 'bad_window' });
    await expect(tryAccept({ turnaroundDays: 0 })).rejects.toMatchObject({ code: 'turnaround_invalid' });
    await expect(tryAccept({ turnaroundDays: 66 })).rejects.toMatchObject({ code: 'turnaround_invalid' });
    await tryAccept({});
    await expect(tryAccept({})).rejects.toMatchObject({ code: 'not_now' });
    await expect(rejectPickup(t.db, { reference, reason: 'x', now: t.clock.now })).rejects.toMatchObject({ code: 'not_now' });
    await expect(acceptPickup(t.db, { reference: 'PMPR-ZZZZZ', pickupOn: '2026-12-12', window: '9', turnaroundDays: 10, now: t.clock.now })).rejects.toMatchObject({ code: 'no_pickup' });
  });

  it('reject needs a reason, which the club sees as typed, in the email and on its page', async () => {
    const { token, reference } = await requested();
    await expect(rejectPickup(t.db, { reference, reason: ' ', now: t.clock.now })).rejects.toMatchObject({ code: 'bad_reason' });
    await rejectPickup(t.db, { reference, reason: 'We’re away that week. Could you do Tue 15 or Wed 16?', now: t.clock.now });
    const sent = await sendMail();
    expect(sent).toHaveLength(2);
    expect(sent[0]!.subject).toBe(`[TEST] Pickup ${reference}: we can’t make those days`);
    expect(sent[0]!.text).toContain('Could you do Tue 15 or Wed 16?');
    expect((await pageOf(token)).pickups!.requests[0]).toMatchObject({ status: 'rejected', statusLabel: 'Not possible', reason: 'We’re away that week. Could you do Tue 15 or Wed 16?' });
  });

  it('cancel: only a confirmed pickup; the reason is optional; the club is emailed', async () => {
    const { token, reference } = await requested();
    await expect(cancelPickup(t.db, { reference, reason: null, now: t.clock.now })).rejects.toMatchObject({ code: 'not_now' });
    await acceptPickup(t.db, { reference, pickupOn: '2026-12-12', window: '9 to 10', turnaroundDays: 10, now: t.clock.now });
    await sendMail();
    await cancelPickup(t.db, { reference, reason: null, now: t.clock.now });
    const sent = await sendMail();
    expect(sent).toHaveLength(2);
    expect(sent[0]!.subject).toBe(`[TEST] Pickup ${reference} cancelled`);
    expect(sent[0]!.text).toContain('on Saturday 12 December 2026');
    expect((await pageOf(token)).pickups!.requests[0]).toMatchObject({ status: 'cancelled', statusLabel: 'Cancelled', reason: null });
  });
});

describe('admin pages', () => {
  it('Pickups lists requests to answer and confirmed ones; Accept from the request page; the club page lists them', async () => {
    const { club, token } = await pickupClub();
    const a = ((await (await ask(token)).json()) as { reference: string }).reference;
    const b = ((await (await ask(token, { note: '<b>hi</b>' })).json()) as { reference: string }).reference;
    const admin = await makeAdmin(t);
    expect(await (await admin.get('/admin/orders')).text()).toContain('href="/admin/pickups"');
    const r = await admin.post(`/admin/pickups/${a}/accept`, { pickupOn: '2026-12-12', window: '9:00 to 10:30', turnaround: '10' });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe(`/admin/pickups/${a}?done=pickup_accepted`);
    const list = await (await admin.get('/admin/pickups')).text();
    expect(list.indexOf(b)).toBeLessThan(list.indexOf('<h2>Confirmed</h2>'));
    expect(list.indexOf(a)).toBeGreaterThan(list.indexOf('<h2>Confirmed</h2>'));
    const detail = await (await admin.get(`/admin/pickups/${b}`)).text();
    expect(detail).toContain('&lt;b&gt;hi&lt;/b&gt;'); // the club's note is escaped
    expect(detail).toContain(`action="/admin/pickups/${b}/accept"`);
    expect(detail).not.toContain('data-testid="overdue-warning"');
    const clubPage = await (await admin.get(`/admin/clubs/${club.id}`)).text();
    expect(clubPage).toContain('<h2>Pickup requests</h2>');
    expect(clubPage).toContain(a);
    expect(clubPage).toContain(b);
  });

  it('a form error comes back on the request page as a 400; an unknown request is a 404; a missing CSRF token is refused', async () => {
    const { token } = await pickupClub();
    const a = ((await (await ask(token)).json()) as { reference: string }).reference;
    const admin = await makeAdmin(t);
    const r = await admin.post(`/admin/pickups/${a}/reject`, { reason: '' });
    expect(r.status).toBe(400);
    expect(await r.text()).toContain('Give the reason the club will see');
    expect((await admin.get('/admin/pickups/PMPR-ZZZZZ')).status).toBe(404);
    expect((await admin.post('/admin/pickups/PMPR-ZZZZZ/accept', {})).status).toBe(404);
    const noCsrf = await admin.app.request(`/admin/pickups/${a}/reject`, {
      method: 'POST', body: 'reason=x', headers: { ...admin.identity(), 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(noCsrf.status).toBe(403);
    expect((await findPickup(t.db, a))!.status).toBe('requested');
  });

  it('agreement 7.5: an invoice unpaid more than 5 business days after it was sent shows a warning on Accept; it can still be accepted', async () => {
    const { club, token } = await pickupClub();
    const a = ((await (await ask(token)).json()) as { reference: string }).reference;
    const batch = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-11-27', paddleCount: 6, notes: null, now: t.clock.now });
    t.clock.now = new Date('2026-11-30T01:00:00Z'); // issued Mon 30 Nov: 5 business days on is Mon 7 Dec
    await invoiceBatch({ db: t.db, seller: { ...DEFAULT_SELLER, payId: 'payments@picklemypaddle.com' }, isProduction: false, now: t.clock.now, payByCard: false }, { reference: batch.reference, unchangedCount: 0, postageAllowanceCents: null });
    const admin = await makeAdmin(t);
    const warned = async () => (await (await admin.get(`/admin/pickups/${a}`)).text()).includes('data-testid="overdue-warning"');
    t.clock.now = new Date('2026-12-07T01:00:00Z');
    expect(await warned()).toBe(false);
    t.clock.now = new Date('2026-12-08T01:00:00Z');
    expect(await warned()).toBe(true);
    expect((await admin.post(`/admin/pickups/${a}/accept`, { pickupOn: '2026-12-12', window: '9 to 10', turnaround: '10' })).status).toBe(303);
  });

});
