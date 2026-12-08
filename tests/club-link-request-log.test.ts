/**
 * SCRUM-114: "Email me my club link": the 14-day counters behind one line, and a log of each day's
 * newest 20 requests (decided 8 Dec 2026).
 *
 *  AC1 the counters are one line, closed by default, that opens the table; a Close button closes it
 *      (the button's behaviour is in tests/e2e/admin.spec.ts).
 *  AC2 each day with requests links to its log: time, address as typed (cut to 254), outcome, club matched.
 *  AC3 only the newest 20 a day are kept; the counts still count every request.
 *  AC4 the nightly job drops the log after 14 days; no IP is stored.
 *  AC5 what was typed is shown escaped.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createClub } from '../src/clubs/clubs.js';
import { clubLinkRequestsSettled, LINK_REQUEST_LOG_PER_DAY, linkRequestCounts, linkRequestLog, pruneLinkRequestCounts, recordLinkRequest } from '../src/clubs/link.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => {
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

const BILLING = 'jo@test.picklemypaddle.com';
async function app() {
  t = await makeApp();
  t.clock.now = new Date('2026-12-08T01:00:00Z'); // Tue 8 Dec 2026, Sydney
  return t;
}
async function activeClub(name: string) {
  const c = await createClub(t.db, { name, billingName: 'Jo Treasurer', billingEmail: BILLING, billingAddress: '1 Court St\nNewtown NSW 2042', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  return c;
}
const ask = async (email: unknown, ip = '203.0.113.9') => {
  const r = await t.app.request('/api/clubs/link', { method: 'POST', body: JSON.stringify({ email }), headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip } });
  await clubLinkRequestsSettled();
  return r.status;
};
const logged = async (day = '2026-12-08') => linkRequestLog(t.db, day);

describe('AC2: each request is logged with the address as typed', () => {
  it('logs every outcome: emailed (with the club), no match, invalid and refused by the limit', async () => {
    await app();
    await activeClub('Inner West PC');
    expect(await ask(` ${BILLING.toUpperCase()} `)).toBe(202);
    t.clock.now = new Date('2026-12-08T01:01:00Z');
    expect(await ask('nobody@test.picklemypaddle.com')).toBe(202);
    t.clock.now = new Date('2026-12-08T01:02:00Z');
    expect(await ask('not an address')).toBe(400);
    for (let i = 0; i < 3; i++) await ask('again@test.picklemypaddle.com', `203.0.113.${20 + i}`);
    t.clock.now = new Date('2026-12-08T01:03:00Z');
    expect(await ask('again@test.picklemypaddle.com', '203.0.113.30')).toBe(429);

    const rows = await logged();
    expect(rows[0]).toMatchObject({ email: 'again@test.picklemypaddle.com', outcome: 'limited', clubs: null });
    expect(rows.find((r) => r.outcome === 'invalid')).toMatchObject({ email: 'not an address' });
    expect(rows.find((r) => r.email === 'nobody@test.picklemypaddle.com')).toMatchObject({ outcome: 'unmatched', clubs: null });
    expect(rows.at(-1)).toMatchObject({ email: BILLING.toUpperCase(), outcome: 'emailed', clubs: 'Inner West PC' });
    expect(rows).toHaveLength(7);
  });

  it('cuts a long address to 254 characters and keeps a non-text one as empty', async () => {
    await app();
    expect(await ask(`${'x'.repeat(300)}@example.com`)).toBe(400);
    expect(await ask({ not: 'text' })).toBe(400);
    const rows = await logged();
    expect(rows.map((r) => r.email.length).sort((a, b) => a - b)).toEqual([0, 254]);
  });

  it('a NUL in what was typed still gets the 400 and the 429, not an error', async () => {
    await app();
    expect(await ask('\u0000')).toBe(400);
    for (let i = 0; i < 3; i++) await ask('a\u0000b@example.com', `203.0.113.${40 + i}`);
    expect(await ask('a\u0000b@example.com', '203.0.113.50')).toBe(429);
    expect((await logged()).map((r) => r.email)).toContain('a\uFFFDb@example.com');
  });

  it('stores no IP address or connection detail', async () => {
    await app();
    const cols = (await t.db.query<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'club_link_requests' ORDER BY 1")).rows.map((r) => r.c);
    expect(cols).toEqual(['at', 'clubs', 'day', 'email', 'id', 'outcome']);
  });
});

describe('AC3: only the newest 20 a day', () => {
  it('keeps the newest 20 of a day, leaves other days alone, and still counts every request', async () => {
    await app();
    await recordLinkRequest(t.db, { outcome: 'unmatched', at: new Date('2026-12-07T01:00:00Z'), email: 'yesterday@example.com' });
    for (let i = 0; i < 25; i++) {
      await recordLinkRequest(t.db, { outcome: 'unmatched', at: new Date(Date.UTC(2026, 11, 8, 1, i)), email: `n${i}@example.com` });
    }
    const rows = await logged();
    expect(rows).toHaveLength(LINK_REQUEST_LOG_PER_DAY);
    expect(rows[0]!.email).toBe('n24@example.com');
    expect(rows.at(-1)!.email).toBe('n5@example.com');
    expect((await logged('2026-12-07')).map((r) => r.email)).toEqual(['yesterday@example.com']);
    expect((await linkRequestCounts(t.db, t.clock.now))[0]!.unmatched).toBe(25);
  });

  it('files a request under its Sydney day', async () => {
    await app();
    await recordLinkRequest(t.db, { outcome: 'invalid', at: new Date('2026-12-07T14:30:00Z'), email: 'late@example.com' }); // 1:30 am on the 8th in Sydney
    expect((await logged()).map((r) => r.email)).toEqual(['late@example.com']);
  });
});

describe('AC4: the nightly clean-up', () => {
  it('drops logged requests older than 14 days with the counters', async () => {
    await app();
    await recordLinkRequest(t.db, { outcome: 'unmatched', at: new Date('2026-11-20T01:00:00Z'), email: 'old@example.com' });
    await recordLinkRequest(t.db, { outcome: 'unmatched', at: new Date('2026-11-25T01:00:00Z'), email: 'kept@example.com' });
    expect(await pruneLinkRequestCounts(t.db, t.clock.now)).toBe(2); // the 20 Nov count and its log row
    expect(await logged('2026-11-20')).toEqual([]);
    expect((await logged('2026-11-25')).map((r) => r.email)).toEqual(['kept@example.com']);
  });
});

describe('AC1, AC2, AC5: the admin pages', () => {
  it('shows the counters behind one closed line with a Close button, and links days with requests', async () => {
    await app();
    await recordLinkRequest(t.db, { outcome: 'unmatched', at: new Date('2026-12-07T01:00:00Z'), email: 'a@example.com' });
    await recordLinkRequest(t.db, { outcome: 'invalid', at: new Date('2026-12-07T02:00:00Z'), email: 'b' });
    const html = await (await (await makeAdmin(t)).get('/admin/clubs')).text();
    expect(html).toMatch(/<details class="link-requests" data-testid="link-requests-toggle">\s*<summary><h2>“Email me my club link”: 2 requests in the last 14 days<\/h2><\/summary>/);
    expect(html).not.toMatch(/<details class="link-requests"[^>]* open/);
    expect(html).toContain('data-close-details>Close</button>');
    expect(html).toContain('<a href="/admin/link-requests/2026-12-07">Mon 7 Dec</a>');
    expect(html).not.toContain('href="/admin/link-requests/2026-12-08"'); // no requests today: no link
  });

  it('lists a day\'s requests, newest first, with what was typed escaped', async () => {
    await app();
    await activeClub('Inner West PC');
    await recordLinkRequest(t.db, { outcome: 'invalid', at: new Date('2026-12-07T01:00:00Z'), email: '<script>alert(1)</script>' });
    await recordLinkRequest(t.db, { outcome: 'emailed', at: new Date('2026-12-07T02:00:00Z'), email: BILLING, clubs: ['Inner West PC'] });
    const res = await (await makeAdmin(t)).get('/admin/link-requests/2026-12-07');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('2 requests that day');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)');
    expect(html.indexOf(BILLING)).toBeLessThan(html.indexOf('&lt;script&gt;'));
    expect(html).toMatch(/Emailed a club<\/td><td>Inner West PC<\/td>/);
    expect(html).toMatch(/Not a valid address<\/td><td>—<\/td>/);
  });

  it('answers a day outside the last 14, or not a date, with 404, and an empty day plainly', async () => {
    await app();
    const a = await makeAdmin(t);
    for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '0000-01-01', '2026-11-24', '2026-12-09', 'yesterday', '2026-12-7', "2026-12-07'"]) expect((await a.get(`/admin/link-requests/${encodeURIComponent(bad)}`)).status).toBe(404);
    expect(await (await a.get('/admin/link-requests/2026-12-01')).text()).toContain('No requests are logged for this day.');
  });

  it('is behind the admin guard', async () => {
    await app();
    expect((await t.app.request('/admin/link-requests/2026-12-07')).status).not.toBe(200);
  });
});
