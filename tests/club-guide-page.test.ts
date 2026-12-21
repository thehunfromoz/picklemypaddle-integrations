/**
 * The club guide behind the club's private link (SCRUM-136; decided 21 Dec 2026).
 *
 *  AC1 a valid link for an Active club gets the club guide and the one-page version, and nothing else.
 *  AC2 no link, a wrong one, a malformed one or a replaced one gets the club page's own "not valid" answer
 *      and nothing of the guide.
 *  AC3 a club that is no longer Active is told so and gets no guide.
 *  AC4 only the two club guide pages can ever be served: never the admin handbook or any other page, and
 *      the request can't name a page.
 *  AC5 the guide is served only if its HTML is safe to show (no image, script, handler or admin address);
 *      otherwise it is not served at all. With no built docs it isn't offered.
 *  AC6 links between the two pages work inside the club page, and none points into the admin.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDocs } from '../src/docs/build.js';
import { loadDocs } from '../src/docs/source.js';
import { createClub, setClubActive } from '../src/clubs/clubs.js';
import { sendClubLink } from '../src/clubs/link.js';
import { processOutbox } from '../src/email/outbox.js';
import type { EmailMessage } from '../src/email/sender.js';
import type { DocsSource } from '../src/docs/source.js';
import { DOCS_BASE, type DocGuide } from '../src/docs/types.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => {
  vi.restoreAllMocks();
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

const BILLING = 'jo@test.picklemypaddle.com';
const ALLOW = ['attila@test.picklemypaddle.com', BILLING];

const CUSTOMER_GUIDE: DocGuide = {
  id: 'customer-guide',
  title: 'Customer guide',
  audience: 'customer',
  pages: [
    { slug: 'index', title: 'PickleMyPaddle customer guide' },
    { slug: 'your-order', title: 'Your order, start to finish' },
    { slug: 'club-guide', title: 'Club guide: from first contact to a paid, returned batch' },
    { slug: 'club-one-page', title: 'Club guide on one page' },
  ],
};
const ADMIN_GUIDE: DocGuide = { id: 'admin-handbook', title: 'Admin handbook', audience: 'admin', pages: [{ slug: 'clubs', title: 'Clubs' }] };
const PAGES: Record<string, string> = {
  'customer-guide/index': '<h1>Index with pilot notes</h1>',
  'customer-guide/your-order': '<h1>Your order</h1><p>PUBLIC ORDER PAGE</p>',
  'customer-guide/club-guide': `<h1 id="g">Club guide</h1><p>Print <a href="${DOCS_BASE}/customer-guide/club-one-page">the one page</a>. Write to <a href="mailto:attila@picklemypaddle.com">us</a>.</p>`,
  'customer-guide/club-one-page': `<h1 id="o">One page</h1><p>The <a href="${DOCS_BASE}/customer-guide/club-guide">full guide</a>.</p>`,
  'admin-handbook/clubs': '<h1>Clubs</h1><p>ADMIN ONLY HANDBOOK TEXT</p>',
};
const fakeDocs = (overrides: Record<string, string> = {}, guides: DocGuide[] = [CUSTOMER_GUIDE, ADMIN_GUIDE]): DocsSource => {
  const pages = { ...PAGES, ...overrides };
  return {
    guides: () => guides,
    guide: (id) => guides.find((g) => g.id === id) ?? null,
    page: (guide, slug) => pages[`${guide}/${slug}`] ?? null,
    image: () => null,
  };
};

async function setup(docs: DocsSource | null = fakeDocs()) {
  t = await makeApp({ docs });
  t.clock.now = new Date('2026-12-08T01:00:00Z');
  const club = await createClub(t.db, { name: 'Inner West PC', billingName: 'Jo Treasurer', billingEmail: BILLING, billingAddress: '1 Court St\nNewtown NSW 2042', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
  const sent: EmailMessage[] = [];
  await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: null }, now: () => t.clock.now });
  const token = /\/club#([A-Za-z0-9_-]{43})/.exec(sent[0]!.text)?.[1];
  expect(token, 'a link was emailed').toBeTruthy();
  return { club, token: token! };
}
const guide = async (body: unknown) => {
  const r = await t.app.request('/api/clubs/guide', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  return { status: r.status, text: await r.text() };
};
const page = async (token: string) => {
  const r = await t.app.request('/api/clubs/page', { method: 'POST', body: JSON.stringify({ token }), headers: { 'Content-Type': 'application/json' } });
  return { status: r.status, body: await r.json() };
};

describe('AC1 and AC6: an Active club with its link gets the club guide', () => {
  it('returns the guide and the one page, in order, with the links between them kept inside the page', async () => {
    const { token } = await setup();
    const r = await guide({ token });
    expect(r.status).toBe(200);
    const body = JSON.parse(r.text) as { active: boolean; pages: { slug: string; title: string; html: string }[] };
    expect(body.active).toBe(true);
    expect(body.pages.map((p) => [p.slug, p.title])).toEqual([
      ['club-guide', 'Club guide: from first contact to a paid, returned batch'],
      ['club-one-page', 'Club guide on one page'],
    ]);
    expect(body.pages[0]!.html).toContain('href="#guide-club-one-page"');
    expect(body.pages[1]!.html).toContain('href="#guide-club-guide"');
    expect(body.pages[0]!.html).toContain('href="mailto:attila@picklemypaddle.com"');
    expect(r.text).not.toContain('/admin');
  });
});

describe('AC2: without a good link there is nothing of the guide', () => {
  it('answers a missing, wrong, malformed or replaced link as the club page does', async () => {
    const { club, token } = await setup();
    const same = await page('x'.repeat(43));
    expect(same.status).toBe(404);
    for (const body of [{}, { token: '' }, { token: 'short' }, { token: 'x'.repeat(43) }, { token: 12345 }, { token: ['a'] }, null]) {
      const r = await guide(body);
      expect(r.status, JSON.stringify(body)).toBe(404);
      expect(JSON.parse(r.text)).toEqual(same.body);
      expect(r.text).not.toContain('Club guide');
    }
    // a replaced link stops working at once
    await sendClubLink(t.db, club.id, { replace: true, now: t.clock.now });
    const old = await guide({ token });
    expect(old.status).toBe(404);
    expect(old.text).not.toContain('Club guide');
  });
});

describe('AC3: a club that is no longer Active', () => {
  it('is told so and gets no guide', async () => {
    const { club, token } = await setup();
    await setClubActive(t.db, club.id, false, t.clock.now);
    const r = await guide({ token });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ active: false });
  });
});

describe('AC4: only the two club guide pages can ever be served', () => {
  it('never serves the admin handbook, the index or the order page, and the request cannot name a page', async () => {
    const { token } = await setup();
    const r = await guide({ token, page: 'clubs', guide: 'admin-handbook', slug: 'your-order' });
    expect(r.status).toBe(200);
    for (const secret of ['ADMIN ONLY HANDBOOK TEXT', 'PUBLIC ORDER PAGE', 'pilot notes']) expect(r.text).not.toContain(secret);
    expect((JSON.parse(r.text) as { pages: unknown[] }).pages).toHaveLength(2);
  });
});

describe('AC5: unsafe or missing guide HTML is not served', () => {
  it.each([
    ['an image', '<h1>g</h1><img src="/admin/docs/customer-guide/images/x.png">'],
    ['a script', '<h1>g</h1><script>alert(1)</script>'],
    ['an event handler', '<h1>g</h1><p onclick="x()">hi</p>'],
    ['an inline style', '<h1>g</h1><p style="color:red">hi</p>'],
    ['a javascript link', '<h1>g</h1><a href="javascript:alert(1)">x</a>'],
    ['an svg', '<h1>g</h1><svg><circle/></svg>'],
    ['a form', '<h1>g</h1><FORM action="/x"><input name="a"></FORM>'],
    ['an encoded javascript link', '<h1>g</h1><a href="&#106;avascript:alert(1)">x</a>'],
    ['a data link', '<h1>g</h1><a href="data:text/html,x">x</a>'],
    ['a link into the admin', `<h1>g</h1><a href="${DOCS_BASE}/admin-handbook/clubs">handbook</a>`],
  ])('refuses a guide with %s', async (_label, html) => {
    const { token } = await setup(fakeDocs({ 'customer-guide/club-guide': html }));
    const r = await guide({ token });
    expect(r.status).toBe(404);
    expect(JSON.parse(r.text)).toEqual({ error: 'no_guide' });
    expect(r.text).not.toContain('alert');
  });

  it('is not offered when the docs were not built, or a page is missing', async () => {
    let s = await setup(null);
    expect((await guide({ token: s.token })).status).toBe(404);
    await t.close();
    s = await setup(fakeDocs({}, [{ ...CUSTOMER_GUIDE, pages: CUSTOMER_GUIDE.pages.filter((p) => p.slug !== 'club-one-page') }]));
    expect((await guide({ token: s.token })).status).toBe(404);
  });
});

describe('AC1 and AC5 on the real guide: what we wrote is what a club sees', () => {
  it('serves the built club guide and one-page version, passing its own safety check, with no admin address', async () => {
    const out = path.join(await mkdtemp(path.join(tmpdir(), 'pmp-guide-')), 'guides');
    await buildDocs(path.resolve('docs'), out);
    const real = loadDocs(out)!;
    const { token } = await setup(real);
    const r = await guide({ token });
    expect(r.status).toBe(200);
    const body = JSON.parse(r.text) as { pages: { slug: string; html: string }[] };
    expect(body.pages.map((p) => p.slug)).toEqual(['club-guide', 'club-one-page']);
    for (const p of body.pages) {
      expect(p.html.length).toBeGreaterThan(500);
      expect(p.html).toBe(real.page('customer-guide', p.slug)!.replaceAll(/href="\/admin\/docs\/customer-guide\/(club-guide|club-one-page)"/g, 'href="#guide-$1"'));
    }
    expect(r.text).not.toContain('/admin');
    expect(body.pages[0]!.html).toContain('attila@picklemypaddle.com');
  });
});

describe('SCRUM-136: the club link emails say the guide is on the page', () => {
  it('the welcome, sent and replaced emails mention the club guide and the one-page version', async () => {
    const { club } = await setup();
    for (const replace of [false, true]) {
      await sendClubLink(t.db, club.id, { replace, now: t.clock.now });
      const sent: EmailMessage[] = [];
      await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: null }, now: () => t.clock.now });
      expect(sent.length).toBeGreaterThan(0);
      for (const m of sent) {
        expect(m.text).toContain('club guide');
        expect(m.text).toContain('one-page version');
      }
    }
  });
});

