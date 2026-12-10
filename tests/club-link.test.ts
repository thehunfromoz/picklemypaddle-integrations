/**
 * The club's private link, /club#<token> (SCRUM-95; decisions 11 Nov and 7 Dec 2026).
 *
 *  AC1 one link per Active club: the token in the fragment and only its hash kept; Send (earlier links
 *      keep working) and Replace (they all stop at once) in admin; the welcome when the "I agree" is
 *      recorded; "Email me my club link" to the club's contacts only, the same answer either way.
 *  AC2 the page: the club's name and each batch (collected, paddles, status, returned, expected back by
 *      from its turnaround) with its invoice (number, total, balance) and Pay by card on the club's own token.
 *  AC3 only that club's batches; no contact, billing or member data.
 *  AC4 rate limited like the other club pages; no token or address in the logs; each event logged.
 *  AC5 a club that isn't Active sees "no longer active", and its invoices can't be opened with the club token.
 *  Turnaround: set when a batch is recorded (default 10, 1 to 65), fixed after; NSW business days.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBatch, createClub, expectedBackBy, findBatch, invoiceBatch, setClubActive } from '../src/clubs/clubs.js';
import { recordAcceptance, sendAgreement } from '../src/clubs/agreements.js';
import { createLead, moveClub, validateLead } from '../src/clubs/leads.js';
import { clubLinkRequestsSettled, clubPageForToken, linkEvents, requestClubLink, sendClubLink } from '../src/clubs/link.js';
import { DEFAULT_SELLER } from '../src/documents/documents.js';
import { processOutbox } from '../src/email/outbox.js';
import { SendError, type EmailMessage } from '../src/email/sender.js';
import { hashToken } from '../src/orders/model.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';
import { fakeStripe, type FakeStripe } from './helpers/fake-stripe.js';

let t: TestApp;
afterEach(async () => {
  vi.restoreAllMocks();
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

const BILLING = 'jo@test.picklemypaddle.com';
const CONTACT = 'attila+club1@test.picklemypaddle.com';
const ALLOW = ['attila@test.picklemypaddle.com', BILLING];
const seller = { ...DEFAULT_SELLER, payId: 'payments@picklemypaddle.com' };

async function activeClub(opts: { stripe?: FakeStripe; name?: string; billing?: string } = {}) {
  t = (t as TestApp | undefined) ?? (await makeApp(opts.stripe ? { stripe: opts.stripe } : {}));
  t.clock.now = new Date('2026-12-08T01:00:00Z'); // Tue 8 Dec 2026, Sydney
  return createClub(t.db, { name: opts.name ?? 'Inner West PC', billingName: 'Jo Treasurer', billingEmail: opts.billing ?? BILLING, billingAddress: '1 Court St\nNewtown NSW 2042', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
}

const sendMail = async () => {
  const sent: EmailMessage[] = [];
  await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: null }, now: () => t.clock.now });
  return sent;
};
const tokenIn = (m: EmailMessage) => /\/club#([A-Za-z0-9_-]{43})/.exec(m.text)?.[1];
const api = async (path: string, body: unknown) => {
  const r = await t.app.request(`/api/clubs/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  await clubLinkRequestsSettled(); // "Email me my club link" works after answering
  return r;
};
const page = async (token: string) => {
  const r = await api('page', { token });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

describe('AC1: the link, its token and how it is sent', () => {
  it('Send emails the link to the billing contact; the token is in the fragment and only its hash is kept', async () => {
    const club = await activeClub();
    expect(await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now })).toEqual({ recipients: 1 });
    const sent = await sendMail();
    expect(sent).toHaveLength(1);
    const m = sent[0]!;
    expect(m.to).toBe(BILLING);
    expect(m.subject).toBe('[TEST] Your club page for Inner West PC');
    expect(m.text).toContain('TEST CLUB LINK');
    expect(m.text).toContain('Hi Jo,');
    expect(m.text).toContain(`${SITE}/club#`);
    expect(m.replyTo).toBe('attila@picklemypaddle.com');
    const token = tokenIn(m)!;
    const stored = (await t.db.query<{ token_hash: Buffer }>('SELECT token_hash FROM club_link_tokens')).rows;
    expect(stored).toHaveLength(1);
    expect(Buffer.compare(stored[0]!.token_hash, hashToken(token))).toBe(0);
    // Nowhere in the database in plain text.
    const dump = JSON.stringify((await t.db.query('SELECT * FROM outbox')).rows) + JSON.stringify((await t.db.query('SELECT * FROM club_link_events')).rows);
    expect(dump).not.toContain(token);
    expect((await page(token)).body).toMatchObject({ active: true, club: { name: 'Inner West PC' } });
  });

  it('goes to the billing contact and the enquiry’s contact, once each, and once if they are the same address', async () => {
    const club = await activeClub();
    await t.db.query('UPDATE clubs SET contact_email = $2, contact_name = $3 WHERE id = $1', [club.id, CONTACT, 'Sam Captain']);
    expect(await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now })).toEqual({ recipients: 2 });
    const sent = await sendMail();
    expect(sent.map((m) => m.to).sort()).toEqual([CONTACT, BILLING].sort());
    expect(sent.find((m) => m.to === BILLING)!.text).toContain('Hi Jo,');
    expect(sent.find((m) => m.to === CONTACT)!.text).toContain('Hi Sam,');
    // Two emails, two tokens: both open the page.
    for (const m of sent) expect((await page(tokenIn(m)!)).status).toBe(200);

    await t.db.query('UPDATE clubs SET contact_email = upper($2) WHERE id = $1', [club.id, BILLING]);
    expect(await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now })).toEqual({ recipients: 1 });
  });

  it('Send keeps earlier links working; Replace stops every earlier link at once and sends a new one', async () => {
    const club = await activeClub();
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    const first = tokenIn((await sendMail())[0]!)!;
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    const second = tokenIn((await sendMail())[0]!)!;
    expect((await page(first)).status).toBe(200);
    expect((await page(second)).status).toBe(200);

    await sendClubLink(t.db, club.id, { replace: true, now: t.clock.now });
    expect((await page(first)).status).toBe(404); // stopped before the new email has even gone
    expect((await page(second)).status).toBe(404);
    const m = (await sendMail())[0]!;
    expect(m.text).toContain('It replaces the earlier one, which no longer works.');
    expect((await page(tokenIn(m)!)).status).toBe(200);
    expect((await page(first)).body).toMatchObject({ error: 'invalid_link' });
  });

  it('Replace calls off link emails not yet gone (retrying or failed): they never bring a working link', async () => {
    const club = await activeClub();
    const outbox = (send: () => Promise<{ id: string }>) =>
      processOutbox({ db: t.db, sender: { name: 'fake', send }, settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: null }, now: () => t.clock.now });
    // Sent to the old address; the provider is briefly away, so it waits to retry.
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    await outbox(async () => { throw new SendError('provider_down', false); });
    expect((await t.db.query<{ state: string }>(`SELECT state FROM outbox WHERE template = 'club_link'`)).rows).toEqual([{ state: 'pending' }]);
    // A temporary failure keeps its token (the email may have gone); the retry would make another.
    expect(Number((await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM club_link_tokens WHERE revoked_at IS NULL')).rows[0]!.n)).toBe(1);

    // The billing address is corrected and the link replaced.
    await t.db.query(`UPDATE clubs SET billing_email = 'attila+new@test.picklemypaddle.com' WHERE id = $1`, [club.id]);
    await sendClubLink(t.db, club.id, { replace: true, now: t.clock.now });
    t.clock.now = new Date(t.clock.now.getTime() + 24 * 3600_000); // well past any retry time
    const sent = await sendMail();
    expect(sent.map((m) => m.to)).toEqual(['attila+new@test.picklemypaddle.com']);
    expect((await t.db.query<{ recipient: string; state: string; last_error: string | null }>(`SELECT recipient, state, last_error FROM outbox WHERE template = 'club_link' ORDER BY id`)).rows).toEqual([
      { recipient: BILLING, state: 'suppressed', last_error: 'replaced' },
      { recipient: 'attila+new@test.picklemypaddle.com', state: 'sent', last_error: null },
    ]);
    const live = (await t.db.query<{ token_hash: Buffer }>('SELECT token_hash FROM club_link_tokens WHERE revoked_at IS NULL')).rows;
    expect(live).toHaveLength(1);
    expect(Buffer.compare(live[0]!.token_hash, hashToken(tokenIn(sent[0]!)!))).toBe(0);
  });

  it('a Replace while a link email is being sent: if that send then fails for now, it is never retried', async () => {
    const club = await activeClub();
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    let replacedDuringSend = false;
    await processOutbox({
      db: t.db,
      sender: {
        name: 'fake',
        send: async () => {
          if (!replacedDuringSend) {
            replacedDuringSend = true;
            await sendClubLink(t.db, club.id, { replace: true, now: t.clock.now }); // Attila presses Replace meanwhile
          }
          throw new SendError('timeout', false);
        },
      },
      settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: null },
      now: () => t.clock.now,
    });
    const rows = (await t.db.query<{ state: string; last_error: string | null }>(`SELECT state, last_error FROM outbox WHERE template = 'club_link' ORDER BY id`)).rows;
    expect(rows[0]).toEqual({ state: 'suppressed', last_error: 'replaced' }); // not put back to 'pending'
    // The token made for the called-off email was revoked by the Replace; nothing else is live yet.
    expect(Number((await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM club_link_tokens WHERE revoked_at IS NULL')).rows[0]!.n)).toBe(0);
  });

  it('a link email that certainly didn’t go leaves no token behind; one that may have gone keeps it', async () => {
    const club = await activeClub();
    const outbox = (err: SendError) =>
      processOutbox({ db: t.db, sender: { name: 'fake', send: async () => { throw err; } }, settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: null }, now: () => t.clock.now });
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    await outbox(new SendError('rejected', true));
    expect((await t.db.query<{ state: string }>(`SELECT state FROM outbox WHERE template = 'club_link'`)).rows).toEqual([{ state: 'failed' }]);
    expect(Number((await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM club_link_tokens')).rows[0]!.n)).toBe(0);
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    await outbox(new SendError('timeout', false));
    expect(Number((await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM club_link_tokens')).rows[0]!.n)).toBe(1);
  });

  it('only an Active club has a link; a link queued before the club went inactive isn’t sent', async () => {
    const club = await activeClub();
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    await setClubActive(t.db, club.id, false, t.clock.now);
    expect(await sendMail()).toHaveLength(0);
    expect((await t.db.query<{ state: string; last_error: string }>(`SELECT state, last_error FROM outbox WHERE template = 'club_link'`)).rows).toEqual([{ state: 'suppressed', last_error: 'club_not_active' }]);
    expect(Number((await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM club_link_tokens')).rows[0]!.n)).toBe(0);
    await expect(sendClubLink(t.db, club.id, { replace: false, now: t.clock.now })).rejects.toMatchObject({ code: 'club_inactive' });
  });

  it('the welcome: recording the "I agree" that makes a club Active emails its contacts the link (and logs it)', async () => {
    t = await makeApp();
    t.clock.now = new Date('2026-12-08T01:00:00Z');
    const v = validateLead({ clubName: 'Lead Club', suburb: 'Newtown', postcode: '2042', contactName: 'Sam Captain', contactEmail: CONTACT, memberCount: '20' }, { isProduction: false, allowList: ALLOW });
    if (!v.ok) throw new Error('bad fixture');
    const { clubId } = await createLead(t.db, v.input, { isProduction: false, now: t.clock.now });
    await moveClub(t.db, clubId, 'meeting', t.clock.now);
    await t.db.query(`UPDATE clubs SET billing_name = 'Jo Treasurer', billing_email = $2, billing_address = '1 Court St' WHERE id = $1`, [clubId, BILLING]);
    const sentAgreement = await sendAgreement(t.db, { clubId, isProduction: false, now: t.clock.now });
    await sendMail();
    const version = (await t.db.query<{ version: number }>('SELECT version FROM club_agreements WHERE id = $1', [sentAgreement.agreementId])).rows[0]!.version;
    await recordAcceptance(t.db, { clubId, version: String(version), acceptedOn: '2026-12-08', acceptedBy: 'Jo', note: '', now: t.clock.now });
    const sent = (await sendMail()).filter((m) => m.subject.includes('Welcome'));
    expect(sent.map((m) => m.to).sort()).toEqual([CONTACT, BILLING].sort());
    expect(sent[0]!.subject).toBe('[TEST] Welcome to PickleMyPaddle: your club page for Lead Club');
    expect(sent[0]!.text).toContain('Thanks for accepting our club agreement');
    expect((await page(tokenIn(sent[0]!)!)).status).toBe(200);
    expect((await linkEvents(t.db, clubId)).map((e) => e.kind)).toEqual(['welcome']);
  });

  it('"Email me my club link": the same answer whether or not the address is a club’s; only the club’s contacts are emailed', async () => {
    const club = await activeClub();
    await t.db.query('UPDATE clubs SET contact_email = $2 WHERE id = $1', [club.id, CONTACT]);
    const unknown = await api('link', { email: 'someone@test.picklemypaddle.com' });
    const known = await api('link', { email: 'JO@test.picklemypaddle.com ' });
    expect(unknown.status).toBe(202);
    expect(known.status).toBe(202);
    expect(await unknown.json()).toEqual(await known.json());
    const sent = await sendMail();
    // Both contacts get it, whichever of them asked; nobody else.
    expect(sent.map((m) => m.to).sort()).toEqual([CONTACT, BILLING].sort());
    expect(sent[0]!.text).toContain('asked for the link');
    expect((await linkEvents(t.db, club.id)).map((e) => e.kind)).toEqual(['requested']);
    // An inactive club's address gets nothing (and still the same answer).
    await setClubActive(t.db, club.id, false, t.clock.now);
    expect(await requestClubLink(t.db, BILLING, t.clock.now)).toEqual({ clubs: 0 });
  });

  it('"Email me my club link" refuses a malformed address and is rate limited per address and per email', async () => {
    await activeClub();
    expect((await api('link', { email: 'not an email' })).status).toBe(400);
    for (let i = 0; i < 3; i++) expect((await api('link', { email: BILLING })).status).toBe(202);
    expect((await api('link', { email: BILLING })).status).toBe(429); // 3 a day per email
    t.peer.address = '203.0.113.99';
    for (let i = 0; i < 10; i++) expect((await api('link', { email: `x${i}@test.picklemypaddle.com` })).status).toBe(202);
    expect((await api('link', { email: 'x99@test.picklemypaddle.com' })).status).toBe(429); // 10 an hour per address (as "Email me my links")
  });

  it('the admin: Send and Replace buttons for an Active club, with the logged events (never the token or address)', async () => {
    const club = await activeClub();
    const admin = await makeAdmin(t);
    const before = await (await admin.get(`/admin/clubs/${club.id}`)).text();
    expect(before).toContain('Club link');
    expect(before).toContain('Send club link');
    expect(before).toContain('Replace club link');
    expect(before).not.toContain('Club link sent</td>');
    const r = await admin.post(`/admin/clubs/${club.id}/link/send`);
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe(`/admin/clubs/${club.id}?done=link_sent`);
    t.clock.now = new Date(t.clock.now.getTime() + 60_000);
    expect((await admin.post(`/admin/clubs/${club.id}/link/replace`)).headers.get('location')).toBe(`/admin/clubs/${club.id}?done=link_replaced`);
    const after = await (await admin.get(`/admin/clubs/${club.id}?done=link_replaced`)).text();
    expect(after).toContain('every earlier club link has stopped working');
    // SCRUM-125: in the Club Change Log, newest first.
    expect(after).toMatch(/<td>Club link replaced<\/td><td>Admin<\/td>[\s\S]*<td>Club link sent<\/td><td>Admin<\/td>/);
    expect((await linkEvents(t.db, club.id)).map((e) => e.kind)).toEqual(['replaced', 'sent']);
    const events = JSON.stringify((await t.db.query('SELECT * FROM club_link_events')).rows);
    expect(events).not.toContain('@');
    await setClubActive(t.db, club.id, false, t.clock.now);
    const inactive = await (await admin.get(`/admin/clubs/${club.id}`)).text();
    expect(inactive).not.toContain('Send club link');
    expect(inactive).toContain('“this link is no longer active”');
    expect((await admin.post(`/admin/clubs/${club.id}/link/send`)).status).toBe(400);
  });
});

describe('AC2 and AC3: what the page shows', () => {
  it('the club’s batches with their dates, counts, statuses and expected return, and the invoice with its balance', async () => {
    const club = await activeClub();
    const older = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-12-01', paddleCount: 5, notes: 'private note', now: t.clock.now });
    await invoiceBatch({ db: t.db, seller, isProduction: false, now: t.clock.now, payByCard: false }, { reference: older.reference, unchangedCount: 1 });
    const newer = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-12-07', paddleCount: 3, notes: null, now: t.clock.now, turnaroundDays: 20 });
    const cancelled = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-12-07', paddleCount: 2, notes: null, now: t.clock.now });
    await t.db.query(`UPDATE batches SET status = 'cancelled' WHERE reference = $1`, [cancelled.reference]);
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    const token = tokenIn((await sendMail()).find((m) => m.subject.includes('club page'))!)!;

    const { status, body } = await page(token);
    expect(status).toBe(200);
    const invoice = (await findBatch(t.db, older.reference))!.invoice!;
    expect(body).toEqual({
      active: true,
      test: true,
      canPayByCard: false,
      club: { name: 'Inner West PC' },
      // SCRUM-96: no method set, so pickups aren't offered (tests/club-pickups.test.ts covers the rest).
      pickups: expect.objectContaining({ canRequest: false, postOnly: true, requests: [] }),
      // No accepted agreement in this fixture, so "I've posted a box" isn't offered either.
      posting: expect.objectContaining({ canPost: false }),
      batches: [
        // Newest first; 7 Dec + 20 business days (Christmas, the Boxing Day holiday and New Year's Day skipped).
        { reference: newer.reference, method: 'pickup', status: 'collected', statusLabel: 'Collected', collectedOn: '2026-12-07', paddleCount: 3, unchangedCount: 0, returnedOn: null, turnaroundDays: 20, expectedBackBy: '2027-01-07', invoice: null },
        // 1 Dec + 10 business days.
        { reference: older.reference, method: 'pickup', status: 'invoiced', statusLabel: 'Invoiced', collectedOn: '2026-12-01', paddleCount: 5, unchangedCount: 1, returnedOn: null, turnaroundDays: 10, expectedBackBy: '2026-12-15', invoice: { number: invoice.number, totalCents: invoice.totalCents, balanceCents: invoice.totalCents, adjustments: [] } },
      ],
    });
    // AC3: nothing about people or the business side: no addresses, emails, notes or ids.
    const raw = JSON.stringify(body);
    for (const leak of [BILLING, 'Jo Treasurer', 'Court St', 'private note', club.id]) expect(raw).not.toContain(leak);
  });

  it('a batch recorded before turnarounds were kept uses the default; a returned batch has no expected date', async () => {
    const club = await activeClub();
    const b = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-12-01', paddleCount: 2, notes: null, now: t.clock.now });
    await t.db.query('UPDATE batches SET turnaround_days = NULL WHERE reference = $1', [b.reference]);
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    const token = tokenIn((await sendMail())[0]!)!;
    expect(((await page(token)).body.batches as unknown[])[0]).toMatchObject({ turnaroundDays: 10, expectedBackBy: '2026-12-15' });
    expect(expectedBackBy({ collectedOn: '2026-12-01', turnaroundDays: 10, returnedOn: '2026-12-10', status: 'returned' })).toBeNull();
    expect(expectedBackBy({ collectedOn: '2026-12-01', turnaroundDays: 10, returnedOn: null, status: 'cancelled' })).toBeNull();
  });

  it('AC3: only that club’s batches, and the club token never opens another club’s invoice', async () => {
    const mine = await activeClub();
    const other = await activeClub({ name: 'Other PC' });
    const theirs = await createBatch(t.db, { clubId: other.id, collectedOn: '2026-12-02', paddleCount: 4, notes: null, now: t.clock.now });
    await invoiceBatch({ db: t.db, seller, isProduction: false, now: t.clock.now, payByCard: false }, { reference: theirs.reference, unchangedCount: 0 });
    await sendMail(); // the other club's invoice email
    await sendClubLink(t.db, mine.id, { replace: false, now: t.clock.now });
    const token = tokenIn((await sendMail())[0]!)!;
    expect((await page(token)).body).toMatchObject({ club: { name: 'Inner West PC' }, batches: [] });
    const number = (await findBatch(t.db, theirs.reference))!.invoice!.number;
    expect((await api('invoice', { token, number })).status).toBe(404);
    expect((await api('pay', { token, number })).status).toBe(404);
  });

  it('a replaced club token no longer opens the club’s own invoice', async () => {
    const club = await activeClub();
    const b = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-12-02', paddleCount: 2, notes: null, now: t.clock.now });
    await invoiceBatch({ db: t.db, seller, isProduction: false, now: t.clock.now, payByCard: false }, { reference: b.reference, unchangedCount: 0 });
    await sendMail();
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    const token = tokenIn((await sendMail())[0]!)!;
    const number = (await findBatch(t.db, b.reference))!.invoice!.number;
    expect((await api('invoice', { token, number })).status).toBe(200);
    await sendClubLink(t.db, club.id, { replace: true, now: t.clock.now });
    expect((await api('invoice', { token, number })).status).toBe(404);
  });

  it('the club token opens its own invoices and pays them by card through (fake) Stripe', async () => {
    const stripe = fakeStripe({ clock: { get now() { return t.clock.now; } } });
    t = await makeApp({ stripe });
    const club = await activeClub();
    const b = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-12-02', paddleCount: 5, notes: null, now: t.clock.now });
    await invoiceBatch({ db: t.db, seller, isProduction: false, now: t.clock.now, payByCard: true }, { reference: b.reference, unchangedCount: 0 });
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    const token = tokenIn((await sendMail()).find((m) => m.subject.includes('club page'))!)!;
    expect((await page(token)).body).toMatchObject({ canPayByCard: true });
    const number = (await findBatch(t.db, b.reference))!.invoice!.number;
    const inv = (await (await api('invoice', { token, number })).json()) as { balanceCents: number; canPayByCard: boolean };
    expect(inv).toMatchObject({ balanceCents: 27000, canPayByCard: true });
    const started = await api('pay', { token, number });
    expect(started.status).toBe(200);
    const [sessionId] = [...stripe.sessions.keys()].slice(-1);
    stripe.pay(sessionId!);
    expect(await (await api('paid', { sessionId })).json()).toEqual({ paid: true, number });
    expect(((await page(token)).body.batches as { status: string; statusLabel: string; invoice: { balanceCents: number } }[])[0]).toMatchObject({ status: 'paid', statusLabel: 'Paid: on its way back soon', invoice: { balanceCents: 0 } });
  });
});

describe('AC4 and AC5: limits, logs, and clubs no longer Active', () => {
  it('a wrong or malformed token gets the same answer, and the page is rate limited per address', async () => {
    await activeClub();
    const wrong = await page('x'.repeat(43));
    const malformed = await page('nope');
    expect(wrong.status).toBe(404);
    expect(malformed).toEqual(wrong);
    for (let i = 0; i < 118; i++) await api('page', { token: 'y'.repeat(43) });
    expect((await api('page', { token: 'y'.repeat(43) })).status).toBe(429);
  });

  it('never logs the token or an email address', async () => {
    const lines: string[] = [];
    const capture = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    const club = await activeClub();
    const admin = await makeAdmin(t);
    await admin.post(`/admin/clubs/${club.id}/link/send`);
    const token = tokenIn((await sendMail())[0]!)!;
    await page(token);
    await api('link', { email: BILLING });
    await sendMail();
    const all = lines.join('\n');
    expect(all).toContain('club_link_requested');
    expect(all).not.toContain(token);
    expect(all).not.toContain('@');
  });

  it('AC5: a club that isn’t Active sees "no longer active", and its club token opens no invoice', async () => {
    const club = await activeClub();
    const b = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-12-02', paddleCount: 2, notes: null, now: t.clock.now });
    await invoiceBatch({ db: t.db, seller, isProduction: false, now: t.clock.now, payByCard: false }, { reference: b.reference, unchangedCount: 0 });
    await sendMail();
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    const token = tokenIn((await sendMail())[0]!)!;
    await setClubActive(t.db, club.id, false, t.clock.now);
    expect(await page(token)).toEqual({ status: 200, body: { active: false, test: true } });
    const number = (await findBatch(t.db, b.reference))!.invoice!.number;
    expect((await api('invoice', { token, number })).status).toBe(404);
    // Reactivated: the same link works again (it was never replaced).
    await setClubActive(t.db, club.id, true, t.clock.now);
    expect((await page(token)).body).toMatchObject({ active: true });
  });
});

describe('turnaround on a batch (decided 7 Dec 2026)', () => {
  it('is set when the batch is recorded: 10 by default, 1 to 65, and kept', async () => {
    const club = await activeClub();
    const base = { clubId: club.id, collectedOn: '2026-12-02', paddleCount: 2, notes: null, now: t.clock.now };
    expect((await createBatch(t.db, base)).turnaroundDays).toBe(10);
    expect((await createBatch(t.db, { ...base, turnaroundDays: 65 })).turnaroundDays).toBe(65);
    for (const bad of [0, 66, 2.5]) await expect(createBatch(t.db, { ...base, turnaroundDays: bad })).rejects.toMatchObject({ code: 'turnaround_invalid' });
    // The database refuses it too.
    const b = await createBatch(t.db, base);
    await expect(t.db.query('UPDATE batches SET turnaround_days = 70 WHERE reference = $1', [b.reference])).rejects.toThrow();
  });

  it('the admin form asks for it (prefilled 10), refuses a bad one, and the batch page shows it with the expected date', async () => {
    const club = await activeClub();
    const admin = await makeAdmin(t);
    const form = await (await admin.get(`/admin/clubs/${club.id}`)).text();
    expect(form).toMatch(/name="turnaround" min="1" max="65" step="1" value="10" required/);
    const bad = await admin.post(`/admin/clubs/${club.id}/batches`, { method: 'pickup', collectedOn: '2026-12-07', paddleCount: '3', turnaround: '66' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('The turnaround is a whole number of business days, 1 to 65.');
    const ok = await admin.post(`/admin/clubs/${club.id}/batches`, { method: 'pickup', collectedOn: '2026-12-07', paddleCount: '3', turnaround: '15' });
    expect(ok.status).toBe(303);
    const ref = /\/admin\/batches\/(PMPB-[A-Z0-9]{5})/.exec(ok.headers.get('location')!)![1]!;
    expect((await findBatch(t.db, ref))!.turnaroundDays).toBe(15);
    const batchPage = await (await admin.get(`/admin/batches/${ref}`)).text();
    // 7 Dec + 15 business days, skipping Christmas and the Boxing Day holiday (Mon 28 Dec): Wed 30 Dec.
    expect(batchPage).toContain('15 business days: expected back by');
    expect(batchPage).toContain('30 Dec 2026');
  });
});

describe('the club page data', () => {
  it('clubPageForToken returns null for a token of no club', async () => {
    await activeClub();
    expect(await clubPageForToken(t.db, 'z'.repeat(43), { isProduction: false, canPayByCard: false })).toBeNull();
    expect(await clubPageForToken(t.db, 42, { isProduction: false, canPayByCard: false })).toBeNull();
  });
});
