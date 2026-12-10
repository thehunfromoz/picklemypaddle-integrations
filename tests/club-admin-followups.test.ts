/**
 * SCRUM-111: follow-ups from SCRUM-95's UAT (decided 8 Dec 2026).
 *
 *  AC1 the Clubs list shows each club's accepted agreement version and when it was recorded, and a newer
 *      version sent with no reply yet.
 *  AC2 "Send latest agreement": a tick box per club and an "All clubs" box, all unticked on load; only the
 *      ticked clubs are sent to (the box behaviour itself is in tests/e2e/admin.spec.ts).
 *  AC3 only Active and Agreement sent clubs; those that accepted the latest version can't be ticked (and are
 *      skipped if sent anyway); a club's status doesn't change.
 *  AC4 a summary afterwards: how many were sent, which were skipped and why. A reload sends nothing.
 *  AC5 the admin CSP allows only its own script (tests/admin.test.ts), served from /admin/admin.js.
 *  AC6 a batch recorded emails the club's contacts: reference, paddles, picked up or received, expected back
 *      by, and the club link (a working token; logged; called off by Replace like any link email).
 *  AC7 a paid club invoice shows "Thank you for your business." instead of how and when to pay; the stored
 *      invoice is unchanged.
 *  AC8 the admin's links are in a ☰ menu.
 *  AC9 "Email me my club link" requests are counted per day by outcome; the counts table holds counts only
 *      (SCRUM-114 adds a separate log of the newest 20 a day: tests/club-link-request-log.test.ts).
 *  AC10 the Clubs page shows the last 14 days; the nightly clean-up drops older days.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { AGREEMENT_VERSIONS, liveAgreement } from '../src/clubs/agreement-versions.js';
import { agreementStandings, recordAcceptance, sendAgreement, sendAgreementToClubs } from '../src/clubs/agreements.js';
import { createBatch, createClub, findBatch, invoiceBatch, setClubActive } from '../src/clubs/clubs.js';
import { clubLinkRequestsSettled, clubPageForToken, linkEvents, linkRequestCounts, pruneLinkRequestCounts, sendClubLink } from '../src/clubs/link.js';
import { recordClubPayment } from '../src/clubs/payments.js';
import { DEFAULT_SELLER, shownNotes, THANK_YOU_NOTE, type DocumentView } from '../src/documents/documents.js';
import { processOutbox } from '../src/email/outbox.js';
import type { EmailMessage } from '../src/email/sender.js';
import { makeAdmin, type TestAdmin } from './helpers/admin.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => {
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

const BILLING = 'jo@test.picklemypaddle.com';
const CONTACT = 'attila+club1@test.picklemypaddle.com';
const ALLOW = ['attila@test.picklemypaddle.com', BILLING];
const LIVE = liveAgreement(false)!;
const FIRST = AGREEMENT_VERSIONS.find((v) => v.version < LIVE.version)!;

async function app() {
  t = (t as TestApp | undefined) ?? (await makeApp());
  t.clock.now = new Date('2026-12-08T01:00:00Z'); // Tue 8 Dec 2026, Sydney
  return t;
}
async function club(name: string, billing = BILLING) {
  await app();
  return createClub(t.db, { name, billingName: 'Jo Treasurer', billingEmail: billing, billingAddress: '1 Court St\nNewtown NSW 2042', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
}
const sendMail = async () => {
  const sent: EmailMessage[] = [];
  await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: null }, now: () => t.clock.now });
  return sent;
};
/** Accepts `version` for the club: sent (with that version as the latest) and recorded. */
async function accept(clubId: string, version = LIVE, on = '2026-12-01') {
  const versions = AGREEMENT_VERSIONS.filter((v) => v.version <= version.version);
  const today = t.clock.now;
  t.clock.now = new Date(`${on}T00:00:00Z`); // sent that morning (Sydney), so the reply can be dated that day
  await sendAgreement(t.db, { clubId, isProduction: false, now: t.clock.now, versions });
  t.clock.now = today;
  await recordAcceptance(t.db, { clubId, version: String(version.version), acceptedOn: on, acceptedBy: 'Jo', note: '', now: t.clock.now });
}
/** Posts the Clubs list's form with these clubs ticked (repeated "club" fields, as a browser sends them). */
async function postTicked(admin: TestAdmin, ids: string[]) {
  const body = new URLSearchParams({ _csrf: admin.csrf() });
  for (const id of ids) body.append('club', id);
  return admin.app.request('/admin/agreements/send', {
    method: 'POST', body: body.toString(),
    headers: { ...admin.identity(), 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin' },
  });
}
const status = async (id: string) => (await t.db.query<{ status: string }>('SELECT status FROM clubs WHERE id = $1', [id])).rows[0]!.status;
const tickFor = (html: string, id: string) => new RegExp(`name="club" value="${id}"`).test(html);

describe('AC1: agreement standing on the Clubs list', () => {
  it('shows the version accepted with the date recorded, and a newer one sent with no reply', async () => {
    const a = await club('Accepted PC');
    const b = await club('Awaiting PC');
    const c = await club('Never sent PC');
    await accept(a.id, LIVE, '2026-12-01');
    await accept(b.id, FIRST, '2026-11-20');
    await sendAgreement(t.db, { clubId: b.id, isProduction: false, now: t.clock.now }); // the latest, no reply yet

    const st = await agreementStandings(t.db);
    expect(st.get(a.id)).toMatchObject({ accepted: { version: LIVE.version, acceptedOn: '2026-12-01' }, awaiting: null });
    expect(st.get(b.id)).toMatchObject({ accepted: { version: FIRST.version, acceptedOn: '2026-11-20' }, awaiting: { version: LIVE.version } });
    expect(st.get(c.id)).toBeUndefined();

    const html = await (await (await makeAdmin(t)).get('/admin/clubs')).text();
    const row = (name: string) => html.slice(html.indexOf(name), html.indexOf('</tr>', html.indexOf(name)));
    expect(row('Accepted PC')).toContain(`${LIVE.label} <span class="small">recorded 1 Dec 2026`);
    expect(row('Awaiting PC')).toContain(`${FIRST.label} <span class="small">recorded 20 Nov 2026`);
    expect(row('Awaiting PC')).toContain(`${LIVE.label} <span class="small">sent 8 Dec 2026, no reply yet`);
    expect(row('Never sent PC')).toContain('None');
  });

  it('a newer version accepted hides the older unaccepted one', async () => {
    const a = await club('Moved on PC');
    await sendAgreement(t.db, { clubId: a.id, isProduction: false, now: t.clock.now, versions: [FIRST] }); // never answered
    await accept(a.id, LIVE);
    expect((await agreementStandings(t.db)).get(a.id)).toMatchObject({ accepted: { version: LIVE.version }, awaiting: null });
  });
});

describe('AC2 and AC3: which clubs can be ticked, and the boxes start unticked', () => {
  it('Active and Agreement sent clubs not yet on the latest version have a box; others don\'t; nothing is pre-ticked', async () => {
    const active = await club('Active PC');
    const done = await club('Done PC');
    await accept(done.id, LIVE);
    const inactive = await club('Inactive PC');
    await setClubActive(t.db, inactive.id, false, t.clock.now);
    const lead = await club('Lead PC');
    await t.db.query("UPDATE clubs SET status = 'meeting' WHERE id = $1", [lead.id]);
    const sent = await club('Sent PC');
    await t.db.query("UPDATE clubs SET status = 'agreement_sent' WHERE id = $1", [sent.id]);

    const html = await (await (await makeAdmin(t)).get('/admin/clubs')).text();
    expect(tickFor(html, active.id)).toBe(true);
    expect(tickFor(html, sent.id)).toBe(true);
    expect(tickFor(html, done.id)).toBe(false);
    expect(tickFor(html, inactive.id)).toBe(false);
    expect(tickFor(html, lead.id)).toBe(false);
    expect(html).toContain('id="all-clubs"');
    expect(html).not.toMatch(/<input[^>]*type="checkbox"[^>]*checked/);
    expect(html).toContain('<script src="/admin/admin.js" defer></script>');
    expect(html).toContain(`Send agreement ${LIVE.label} to the ticked clubs`);
  });
});

describe('AC3 and AC4: sending to the ticked clubs', () => {
  it('sends only to the ticked clubs, keeps their status, and says what happened; a reload sends nothing', async () => {
    const a = await club('Alpha PC');
    const b = await club('Bravo PC');
    const c = await club('Charlie PC'); // not ticked
    const done = await club('Done PC');
    await accept(done.id, LIVE);
    await sendMail();
    const admin = await makeAdmin(t);

    const res = await postTicked(admin, [a.id, b.id, done.id]);
    expect(res.status).toBe(303);
    const where = res.headers.get('location')!;
    expect(where).toMatch(/^\/admin\/clubs\?/);

    const sent = await sendMail();
    expect(sent).toHaveLength(2);
    expect(sent.every((m) => m.subject.includes('agreement'))).toBe(true);
    const to = (await t.db.query<{ club_id: string }>(`SELECT club_id::text AS club_id FROM club_agreements WHERE version = $1 AND accepted_on IS NULL`, [LIVE.version])).rows.map((r) => r.club_id).sort();
    expect(to).toEqual([a.id, b.id].sort());
    expect(await status(a.id)).toBe('active');
    expect(await status(b.id)).toBe('active');
    expect(await status(c.id)).toBe('active');

    const page = await (await admin.get(where)).text();
    expect(page).toContain(`Agreement ${LIVE.label} is queued to 2 clubs`);
    expect(page).toContain('Skipped: Done PC (already accepted it).');
    // Reloading the summary sends nothing more.
    await admin.get(where);
    expect(await sendMail()).toHaveLength(0);
  });

  it('an Agreement sent club stays Agreement sent; Inactive or Meeting arranged ones ticked by hand are skipped', async () => {
    const s = await club('Sent PC');
    await t.db.query("UPDATE clubs SET status = 'agreement_sent' WHERE id = $1", [s.id]);
    const off = await club('Off PC');
    await setClubActive(t.db, off.id, false, t.clock.now);
    const meeting = await club('Meeting PC'); // a lead at Meeting arranged gets its agreement from its own page, not here
    await t.db.query("UPDATE clubs SET status = 'meeting' WHERE id = $1", [meeting.id]);
    const r = await sendAgreementToClubs(t.db, { clubIds: [s.id, off.id, meeting.id], isProduction: false, now: t.clock.now });
    expect(r.sent.map((x) => x.name)).toEqual(['Sent PC']);
    expect(r.skipped).toEqual([{ id: meeting.id, name: 'Meeting PC', why: 'status' }, { id: off.id, name: 'Off PC', why: 'status' }]);
    expect(await status(s.id)).toBe('agreement_sent');
    expect(await status(off.id)).toBe('inactive');
    expect(await status(meeting.id)).toBe('meeting');
  });

  it('nothing ticked, or ids that aren\'t clubs, is refused with a message', async () => {
    await club('Alpha PC');
    const admin = await makeAdmin(t);
    const res = await postTicked(admin, []);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Tick at least one club');
    expect((await postTicked(admin, ['not-a-uuid'])).status).toBe(400);
  });

  it('production with no approved version refuses', async () => {
    const a = await club('Alpha PC');
    await expect(sendAgreementToClubs(t.db, { clubIds: [a.id], isProduction: true, now: t.clock.now, versions: AGREEMENT_VERSIONS.map((v) => ({ ...v, approvedOn: null })) }))
      .rejects.toMatchObject({ code: 'no_live_agreement' });
  });
});

describe('AC5: the admin script', () => {
  it('is served from /admin/admin.js as JavaScript and drives only the Clubs list\'s boxes', async () => {
    await app();
    const res = await (await makeAdmin(t)).get('/admin/admin.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/javascript');
    const js = await res.text();
    expect(js).toContain("getElementById('all-clubs')");
    expect(js).toContain("addEventListener('pageshow'");
    expect(js).not.toMatch(/fetch\(|XMLHttpRequest|innerHTML|eval\(/);
  });
});

describe('AC6: the email when a batch is picked up or received', () => {
  it('goes to both contacts with the batch, the dates and a working club link, and is logged', async () => {
    const c = await club('Inner West PC');
    await t.db.query('UPDATE clubs SET contact_email = $2, contact_name = $3 WHERE id = $1', [c.id, CONTACT, 'Sam Captain']);
    const b = await createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-07', paddleCount: 12, notes: null, now: t.clock.now, turnaroundDays: 15 });
    const sent = await sendMail();
    expect(sent.map((m) => m.to).sort()).toEqual([CONTACT, BILLING].sort());
    const m = sent.find((x) => x.to === BILLING)!;
    expect(m.subject).toBe(`[TEST] Batch ${b.reference}: we’ve picked up your 12 paddles`);
    expect(m.text).toContain('Hi Jo,');
    expect(m.text).toContain('picked up 12 paddles from Inner West PC on Monday 7 December 2026');
    expect(m.text).toContain(`They’re batch ${b.reference}`);
    expect(m.text).toContain('Expect them back by Wednesday 30 December 2026 (15 business days).');
    expect(sent.find((x) => x.to === CONTACT)!.text).toContain('Hi Sam,');
    const token = /\/club#([A-Za-z0-9_-]{43})/.exec(m.text)![1]!;
    const view = await clubPageForToken(t.db, token, { isProduction: false, canPayByCard: false });
    expect(view).toMatchObject({ active: true, batches: [{ reference: b.reference, paddleCount: 12 }] });
    expect((await linkEvents(t.db, c.id)).map((e) => e.kind)).toEqual(['batch']);
  });

  it('says "received" for a batch that came by post, and only once if both contacts are the same', async () => {
    const c = await club('Postal PC');
    await t.db.query('UPDATE clubs SET contact_email = upper(billing_email) WHERE id = $1', [c.id]);
    const b = await createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-08', paddleCount: 1, notes: null, now: t.clock.now, method: 'post' });
    const sent = await sendMail();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe(`[TEST] Batch ${b.reference}: we’ve received your 1 paddle`);
    expect(sent[0]!.text).toContain('received 1 paddle from Postal PC by post on Tuesday 8 December 2026');
  });

  it('a Replace before it goes calls it off, so it never carries a link', async () => {
    const c = await club('Inner West PC');
    await createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-07', paddleCount: 3, notes: null, now: t.clock.now });
    await sendClubLink(t.db, c.id, { replace: true, now: t.clock.now });
    const sent = await sendMail();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toContain('Your club page');
    expect((await t.db.query("SELECT 1 FROM outbox WHERE payload->>'clubLinkReason' = 'batch' AND state = 'suppressed' AND last_error = 'replaced'")).rows).toHaveLength(1);
  });

  it('a batch that can\'t be recorded sends nothing', async () => {
    const c = await club('Inner West PC');
    await expect(createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-07', paddleCount: 0, notes: null, now: t.clock.now })).rejects.toMatchObject({ code: 'bad_count' });
    expect(await sendMail()).toHaveLength(0);
  });
});

describe('AC7: a paid invoice thanks the club instead of asking it to pay', () => {
  it('the admin invoice page drops the payment notes once paid in full; the stored invoice keeps them', async () => {
    const c = await club('Inner West PC');
    const b = await createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-07', paddleCount: 2, notes: null, now: t.clock.now });
    await invoiceBatch({ db: t.db, seller: { ...DEFAULT_SELLER, payId: 'payments@picklemypaddle.com' }, isProduction: false, now: t.clock.now }, { reference: b.reference, unchangedCount: 0 });
    const inv = (await findBatch(t.db, b.reference))!.invoice!;
    const admin = await makeAdmin(t);
    const before = await (await admin.get(`/admin/documents/${inv.number}`)).text();
    expect(before).toContain('Payment is due before your paddles are returned');
    expect(before).not.toContain(THANK_YOU_NOTE);

    await recordClubPayment(t.db, { batchReference: b.reference, method: 'payid', amountCents: inv.totalCents, paidOn: '2026-12-08', reference: null, by: 'attila', now: t.clock.now });
    const after = await (await admin.get(`/admin/documents/${inv.number}`)).text();
    expect(after).toContain('Paid in full');
    expect(after).toContain(THANK_YOU_NOTE);
    expect(after).not.toContain('Payment is due before');
    expect(after).not.toContain('How to pay:');
    expect(after).not.toContain('Payment is in full for each invoice.');
    const snap = JSON.parse((await t.db.query<{ snapshot: string }>('SELECT snapshot FROM documents WHERE number = $1', [inv.number])).rows[0]!.snapshot);
    expect(snap.notes.join(' ')).toContain('Payment is due before');
  });

  it('keeps every other note, and credit notes and unpaid invoices are untouched', () => {
    const notes = ['All items are taxable sales.', 'Payment is due before your paddles are returned (dropped off or posted back).', 'How to pay: PayID…', 'Payment is in full for each invoice.'];
    const v = (kind: string, paid: boolean) => ({ snapshot: { kind, notes }, paid: paid ? { on: '2026-12-08', method: 'card' } : null }) as unknown as DocumentView;
    expect(shownNotes(v('invoice', true))).toEqual(['All items are taxable sales.', THANK_YOU_NOTE]);
    expect(shownNotes(v('invoice', false))).toEqual(notes);
    expect(shownNotes(v('credit_note', true))).toEqual(notes);
    expect(shownNotes(v('receipt', true))).toEqual(notes); // a retail receipt is always paid: shown as issued
  });
});

describe('AC8: the admin menu', () => {
  it('every page has the ☰ menu with each section, and no loose links in the bar', async () => {
    await app();
    const html = await (await (await makeAdmin(t)).get('/admin/orders')).text();
    const bar = html.slice(html.indexOf('<header class="bar">'), html.indexOf('</header>'));
    expect(bar).toContain('<details class="menu">');
    expect(bar).toContain('<summary>☰ Menu</summary>');
    const menu = bar.slice(bar.indexOf('<details'));
    for (const [href, label] of [['/admin/orders', 'Orders'], ['/admin/batches', 'Open batches'], ['/admin/clubs', 'Clubs'], ['/admin/codes', 'Discount codes'], ['/admin/documents', 'Documents'], ['/admin/retention', 'Retention']]) {
      expect(menu).toContain(`<a href="${href}">${label}</a>`);
    }
    expect(bar.slice(0, bar.indexOf('<details')).match(/<a /g)).toHaveLength(1); // only the home link outside it
  });
});

describe('AC9 and AC10: "Email me my club link" counters', () => {
  const ask = async (email: unknown, ip = '203.0.113.9') => {
    const r = await t.app.request('/api/clubs/link', { method: 'POST', body: JSON.stringify({ email }), headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip } });
    await clubLinkRequestsSettled();
    return r.status;
  };
  const today = async () => (await linkRequestCounts(t.db, t.clock.now))[0]!;

  it('counts each outcome for the day and keeps nothing else', async () => {
    await club('Inner West PC');
    expect(await ask(BILLING)).toBe(202);
    expect(await ask('nobody@test.picklemypaddle.com')).toBe(202);
    expect(await ask('not an address')).toBe(400);
    expect(await today()).toEqual({ day: '2026-12-08', emailed: 1, unmatched: 1, limited: 0, invalid: 1 });
    // The per-address limit is 3 a day: the 4th for the same address is refused, and counted.
    for (let i = 0; i < 3; i++) await ask('again@test.picklemypaddle.com', `203.0.113.${20 + i}`);
    expect(await ask('again@test.picklemypaddle.com', '203.0.113.30')).toBe(429);
    expect(await today()).toMatchObject({ unmatched: 4, limited: 1 });
    // Only counts: no address or connection in the table.
    const cols = (await t.db.query<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'club_link_request_counts' ORDER BY 1")).rows.map((r) => r.c);
    expect(cols).toEqual(['day', 'n', 'outcome']);
    expect((await t.db.query('SELECT * FROM club_link_request_counts')).rows.length).toBeLessThanOrEqual(4);
  });

  it('a day runs on Sydney time, the Clubs page shows 14 days, and the clean-up drops older ones', async () => {
    await app();
    for (const [day, n] of [['2026-11-20', 5], ['2026-11-25', 2], ['2026-12-07', 3]] as const) {
      await t.db.query("INSERT INTO club_link_request_counts (day, outcome, n) VALUES ($1, 'unmatched', $2)", [day, n]);
    }
    const days = await linkRequestCounts(t.db, t.clock.now);
    expect(days).toHaveLength(14);
    expect(days[0]!.day).toBe('2026-12-08');
    expect(days[13]!.day).toBe('2026-11-25');
    expect(days.find((d) => d.day === '2026-12-07')!.unmatched).toBe(3);
    expect(days.find((d) => d.day === '2026-11-25')!.unmatched).toBe(2);

    const html = await (await (await makeAdmin(t)).get('/admin/clubs')).text();
    expect(html).toContain('“Email me my club link”: 5 requests in the last 14 days'); // SCRUM-114: one line that opens
    expect(html).toContain('No club matched');
    expect(html).toContain('Mon 7 Dec');

    expect(await pruneLinkRequestCounts(t.db, t.clock.now)).toBe(1); // 20 Nov
    expect((await t.db.query('SELECT day::text AS d FROM club_link_request_counts ORDER BY 1')).rows).toEqual([{ d: '2026-11-25' }, { d: '2026-12-07' }]);
  });
});

describe('the club link\'s events on the club page', () => {
  it('SCRUM-125: are in the Club Change Log, not a Link history of their own', async () => {
    const c = await club('Inner West PC');
    await sendClubLink(t.db, c.id, { replace: false, now: t.clock.now });
    const html = await (await (await makeAdmin(t)).get(`/admin/clubs/${c.id}`)).text();
    expect(html).not.toContain('Link history');
    expect(html).toMatch(/<td>Club link sent<\/td><td>Admin<\/td><td><code>\{\}<\/code><\/td>/);
  });
});
