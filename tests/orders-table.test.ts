/**
 * SCRUM-113: the admin Orders page lists individual orders and club batches in one table
 * (decided 8 Dec 2026).
 *
 *  AC1 orders and club batches together; "Individuals" and "Clubs" boxes, both ticked by default.
 *  AC2 a batch counts under the closest order status; "Waiting on you" also lists Collected and Paid batches.
 *  AC3 columns Type, Reference, Customer or club, Paddles, Status, Created, Last action, Flags; rows link through.
 *  AC4 newest first by default; each column sorts, and again reverses.
 *  AC5 10 rows a page by default (25, 50, 100 to choose), page links; the warnings count every order.
 *  AC6 search by part of a reference, a customer's name or a club's name.
 *  AC7 all in the URL; bad sort, size, page or who values fall back to the defaults.
 *  AC8 smoke-test orders stay hidden.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { listBatchesForOrders, type ListedOrder } from '../src/admin/data.js';
import { BATCH_UNDER, DEFAULT_QUERY, listHref, matchesSearch, orderRow, pageOf, parseListQuery, sortRows, type ListRow } from '../src/admin/order-list.js';
import { createBatch, createClub, invoiceBatch } from '../src/clubs/clubs.js';
import { DEFAULT_SELLER } from '../src/documents/documents.js';
import { makeAdmin, type TestAdmin } from './helpers/admin.js';
import { makeApp, orderForm, post, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => {
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

async function setup(): Promise<TestAdmin> {
  t = await makeApp();
  t.clock.now = new Date('2026-12-08T01:00:00Z'); // Tue 8 Dec 2026, Sydney
  return makeAdmin(t);
}
async function placeOrder(name = 'Test Player', email?: string): Promise<string> {
  const res = await post(t, await orderForm(t, { overrides: { name }, ...(email ? { email } : {}) }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { reference: string }).reference;
}
async function club(name: string) {
  return createClub(t.db, { name, billingName: 'Jo Treasurer', billingEmail: 'jo@test.picklemypaddle.com', billingAddress: '1 Court St\nNewtown NSW 2042', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
}
const batch = (clubId: string, paddleCount = 4, collectedOn = '2026-12-07') => createBatch(t.db, { clubId, collectedOn, paddleCount, notes: null, now: t.clock.now });
const page = async (a: TestAdmin, query = '') => (await a.get(`/admin/orders${query}`)).text();
/** The references in the table, top to bottom. */
const refs = (html: string) => [...html.matchAll(/<a class="ref" href="[^"]+">([^<]+)<\/a>/g)].map((m) => m[1]!);

describe('AC1, AC3: orders and club batches in one table', () => {
  it('lists both by default, with the columns and links, and the who-boxes ticked', async () => {
    const a = await setup();
    const order = await placeOrder('Sam Smasher');
    const c = await club('Newtown Picklers');
    const b = await batch(c.id, 7);
    const html = await page(a, '?status=all');
    expect(html).toContain(`<a class="ref" href="/admin/orders/${order}">${order}</a>`);
    expect(html).toContain(`<a class="ref" href="/admin/batches/${b.reference}">${b.reference}</a>`);
    for (const col of ['Type', 'Reference', 'Customer or club', 'Paddles', 'Status', 'Created', 'Last action', 'Flags']) expect(html).toContain(`>${col}`);
    expect(html).toMatch(/<td>Individual<\/td>[\s\S]*?<td>Sam Smasher<\/td><td>1<\/td>/);
    expect(html).toMatch(/<td>Club<\/td>[\s\S]*?<td>Newtown Picklers<\/td><td>7<\/td>[\s\S]*?Collected/);
    expect(html).toContain('<td>8 Dec 2026</td>'); // created and last action, as dates
    expect(html).toMatch(/name="ind" value="1" data-testid="who-individuals" checked/);
    expect(html).toMatch(/name="club" value="1" data-testid="who-clubs" checked/);
  });

  it('shows only the kind that is ticked, and nothing when neither is', async () => {
    const a = await setup();
    const order = await placeOrder();
    const b = await batch((await club('Newtown Picklers')).id);
    expect(refs(await page(a, '?status=all&f=1&ind=1'))).toEqual([order]);
    expect(refs(await page(a, '?status=all&f=1&club=1'))).toEqual([b.reference]);
    const none = await page(a, '?status=all&f=1');
    expect(refs(none)).toEqual([]);
    expect(none).toContain('Nothing here.');
    expect(none).not.toMatch(/data-testid="who-clubs" checked/);
  });

  it('never lists smoke-test orders (AC8)', async () => {
    const a = await setup();
    const smoke = await placeOrder('Smoke', 'smoke+run1@example.com');
    expect(await page(a, '?status=all')).not.toContain(smoke);
  });
});

describe('AC2: batches under the status filters', () => {
  it('maps each batch status to the closest order status', () => {
    expect(BATCH_UNDER).toEqual({ expected: 'submitted', collected: 'in_queue', invoiced: 'accepted', paid: 'paid', returned: 'completed', cancelled: 'withdrawn' });
  });

  it('lists a Collected batch under In queue and Waiting on you; once invoiced, under Accepted and not Waiting', async () => {
    const a = await setup();
    const c = await club('Newtown Picklers');
    const b = await batch(c.id, 4);
    expect(await page(a, '?status=in_queue')).toContain(b.reference);
    expect(await page(a)).toContain(b.reference); // Waiting on you is the default
    expect(await page(a, '?status=accepted')).not.toContain(b.reference);
    await invoiceBatch({ db: t.db, now: t.clock.now, seller: DEFAULT_SELLER, isProduction: false }, { reference: b.reference, unchangedCount: 0 });
    expect(await page(a, '?status=accepted')).toContain(b.reference);
    expect(await page(a, '?status=in_queue')).not.toContain(b.reference);
    expect(await page(a)).not.toContain(b.reference);
  });

  it('lists a Paid batch not yet back under Waiting on you, flagged "To take back"; a returned one is not', async () => {
    const a = await setup();
    const c = await club('Newtown Picklers');
    const paid = await batch(c.id);
    const back = await batch(c.id);
    await t.db.query(`UPDATE batches SET status = 'paid', returned_on = NULL WHERE reference = $1`, [paid.reference]);
    await t.db.query(`UPDATE batches SET status = 'paid', returned_on = '2026-12-08' WHERE reference = $1`, [back.reference]);
    const waiting = await page(a);
    expect(waiting).toContain(paid.reference);
    expect(waiting).not.toContain(back.reference);
    expect(waiting).toMatch(new RegExp(`${paid.reference}[\\s\\S]*?To take back`));
    // A batch paid after it came back (the flow before SCRUM-102) is finished: Completed, not Paid.
    expect((await listBatchesForOrders(t.db, 'paid', t.clock.now)).map((x) => x.reference)).toEqual([paid.reference]);
    expect((await listBatchesForOrders(t.db, 'completed', t.clock.now)).map((x) => x.reference)).toEqual([back.reference]);
  });

  it('lists a returned batch under Completed and a cancelled one under Withdrawn, on the page', async () => {
    const a = await setup();
    const c = await club('Newtown Picklers');
    const returned = await batch(c.id);
    const cancelled = await batch(c.id);
    await t.db.query(`UPDATE batches SET status = 'returned', returned_on = '2026-12-08' WHERE reference = $1`, [returned.reference]);
    await t.db.query(`UPDATE batches SET status = 'cancelled' WHERE reference = $1`, [cancelled.reference]);
    expect(refs(await page(a, '?status=completed'))).toEqual([returned.reference]);
    expect(refs(await page(a, '?status=withdrawn'))).toEqual([cancelled.reference]);
    expect(refs(await page(a))).toEqual([]);
    expect(await page(a, '?status=completed')).toMatch(/<span class="badge">Returned<\/span>/);
  });
});

describe('AC4: sorting', () => {
  const at = (iso: string) => new Date(iso);
  const row = (reference: string, name: string, paddles: number, created: string, status: ListedOrder['status'] = 'submitted'): ListRow =>
    orderRow({ reference, name, paddles, createdAt: at(created), statusChangedAt: at(created), status } as ListedOrder);
  const rows = [row('PMP-BBBBB', 'zoe', 3, '2026-12-01T00:00:00Z'), row('PMP-AAAAA', 'Adam', 10, '2026-12-03T00:00:00Z', 'paid'), row('PMP-CCCCC', 'mia', 1, '2026-12-02T00:00:00Z')];
  const labels = { order: (s: string) => s, batch: (s: string) => s };
  const order = (sort: Parameters<typeof sortRows>[1], dir: 'asc' | 'desc') => sortRows(rows, sort, dir, labels).map((r) => r.reference);

  it('sorts newest first by default, and by each column either way', () => {
    expect(order(DEFAULT_QUERY.sort, DEFAULT_QUERY.dir)).toEqual(['PMP-AAAAA', 'PMP-CCCCC', 'PMP-BBBBB']);
    expect(order('created', 'asc')).toEqual(['PMP-BBBBB', 'PMP-CCCCC', 'PMP-AAAAA']);
    expect(order('reference', 'asc')).toEqual(['PMP-AAAAA', 'PMP-BBBBB', 'PMP-CCCCC']);
    expect(order('name', 'asc')).toEqual(['PMP-AAAAA', 'PMP-CCCCC', 'PMP-BBBBB']); // case doesn't matter
    expect(order('name', 'desc')).toEqual(['PMP-BBBBB', 'PMP-CCCCC', 'PMP-AAAAA']);
    expect(order('paddles', 'asc')).toEqual(['PMP-CCCCC', 'PMP-BBBBB', 'PMP-AAAAA']);
    expect(order('status', 'asc')[0]).toBe('PMP-AAAAA'); // "paid" before "submitted"
  });

  it('puts the newest order at the top of the page, and a heading link sorts and then reverses', async () => {
    const a = await setup();
    const c = await club('Newtown Picklers');
    const first = await batch(c.id, 2);
    t.clock.now = new Date('2026-12-08T02:00:00Z');
    const second = await batch(c.id, 9);
    expect(refs(await page(a, '?status=all'))).toEqual([second.reference, first.reference]);
    const html = await page(a, '?status=all');
    expect(html).toContain('href="/admin/orders?status=all&amp;sort=paddles&amp;dir=asc"');
    expect(refs(await page(a, '?status=all&sort=paddles&dir=asc'))).toEqual([first.reference, second.reference]);
    const asc = await page(a, '?status=all&sort=paddles&dir=asc');
    expect(asc).toContain('aria-sort="ascending"');
    expect(asc).toContain('href="/admin/orders?status=all&amp;sort=paddles&amp;dir=desc"');
  });
});

describe('AC5: paging', () => {
  it('pages any list and keeps a page past the end on the last page', () => {
    const list = Array.from({ length: 23 }, (_, i) => i);
    expect(pageOf(list, 10, 1)).toEqual({ rows: list.slice(0, 10), page: 1, pages: 3 });
    expect(pageOf(list, 10, 3)).toEqual({ rows: [20, 21, 22], page: 3, pages: 3 });
    expect(pageOf(list, 10, 9).page).toBe(3);
    expect(pageOf([], 10, 1)).toEqual({ rows: [], page: 1, pages: 1 });
  });

  it('shows 10 rows by default with page links, and the size can be chosen', async () => {
    const a = await setup();
    const c = await club('Newtown Picklers');
    for (let i = 0; i < 12; i++) {
      t.clock.now = new Date(Date.UTC(2026, 11, 8, 1, i));
      await batch(c.id, i + 1);
    }
    const one = await page(a, '?status=all');
    expect(refs(one)).toHaveLength(10);
    expect(one).toContain('Page 1 of 2 · 12 rows');
    expect(one).toContain('href="/admin/orders?status=all&amp;page=2">Next</a>');
    const two = await page(a, '?status=all&page=2');
    expect(refs(two)).toHaveLength(2);
    expect(new Set([...refs(one), ...refs(two)]).size).toBe(12);
    expect(two).toContain('href="/admin/orders?status=all">Previous</a>');
    expect(two).not.toContain('>Next</a>');
    expect(refs(await page(a, '?status=all&page=9'))).toEqual(refs(two)); // past the end: the last page
    expect(refs(await page(a, '?status=all&size=25'))).toHaveLength(12);
    expect(await page(a, '?status=all&size=25')).toContain('<option value="25" selected>');
  });

  it('uses the shared table pattern: a scroll box, Rows at the foot with the same choices as every admin table, and changing Rows keeps the rest (SCRUM-124)', async () => {
    const a = await setup();
    await placeOrder('Sam Payer', 'sam@test.picklemypaddle.com');
    const html = await page(a, '?status=all&f=1&ind=1&q=sam&sort=name&dir=asc&size=25');
    expect(html).toContain('<div class="scroll" role="region" aria-label="Orders" tabindex="0" data-testid="orders-scroll">');
    expect(html).toMatch(/<select name="size" aria-label="Orders: rows per page" data-testid="page-size"><option value="3">3<\/option><option value="10">10<\/option><option value="25" selected>25<\/option><option value="50">50<\/option><option value="100">100<\/option><\/select>/);
    // The Rows form (at the foot) carries the status, who-boxes, search and sort, but not the page or size it is changing.
    const foot = html.slice(html.indexOf('<div class="table-foot">'));
    for (const field of ['status=all', 'f=1', 'ind=1', 'q=sam', 'sort=name', 'dir=asc']) {
      const [k, v] = field.split('=');
      expect(foot, field).toContain(`<input type="hidden" name="${k}" value="${v}">`);
    }
    expect(foot).not.toContain('name="page"');
    expect(foot).not.toContain('<input type="hidden" name="size"');
    // The top form carries the chosen size so Apply doesn't lose it, and no longer has a Rows choice.
    const top = html.slice(html.indexOf('<form class="list-options"'), html.indexOf('</form>'));
    expect(top).toContain('<input type="hidden" name="size" value="25">');
    expect(top).not.toContain('<select');
    expect(await page(a, '?status=all&size=3')).toContain('<option value="3" selected>');
  });

  it('counts every order in the warnings, not only the page shown', async () => {
    const a = await setup();
    t.clock.now = new Date('2026-10-26T01:00:00Z'); // Monday, Sydney
    await placeOrder('One', 'one@test.picklemypaddle.com');
    await placeOrder('Two', 'two@test.picklemypaddle.com');
    t.clock.now = new Date('2026-10-28T14:00:00Z'); // both past the reply promise
    const html = await page(a, '?size=10&f=1&club=1'); // individuals unticked: no order rows shown
    expect(refs(html)).toEqual([]);
    expect(html).toContain('2 orders past the 1-business-day reply promise');
  });
});

describe('AC6: search', () => {
  it('matches part of a reference, a customer name or a club name, ignoring case', () => {
    const r = orderRow({ reference: 'PMP-AB12C', name: 'Sam  Smasher', paddles: 1, createdAt: new Date(), statusChangedAt: new Date() } as ListedOrder);
    expect(matchesSearch(r, 'ab12')).toBe(true);
    expect(matchesSearch(r, 'sam smash')).toBe(true);
    expect(matchesSearch(r, '  ')).toBe(true);
    expect(matchesSearch(r, 'newtown')).toBe(false);
  });

  it('filters the table by what is typed, across orders and batches', async () => {
    const a = await setup();
    const sam = await placeOrder('Sam Smasher', 'sam@test.picklemypaddle.com');
    await placeOrder('Alex Ace', 'alex@test.picklemypaddle.com');
    const b = await batch((await club('Newtown Picklers')).id);
    expect(refs(await page(a, '?status=all&q=smash'))).toEqual([sam]);
    expect(refs(await page(a, '?status=all&q=NEWTOWN'))).toEqual([b.reference]);
    expect(refs(await page(a, `?status=all&q=${b.reference.slice(5, 9).toLowerCase()}`))).toContain(b.reference);
    const html = await page(a, '?status=all&q=%3Cscript%3E');
    expect(html).toContain('value="&lt;script&gt;"');
    expect(html).not.toContain('<script>');
  });
});

describe('AC7: in the URL, with defaults for bad values', () => {
  it('reads the options, falling back to the defaults', () => {
    const read = (q: string) => parseListQuery((n) => new URLSearchParams(q).get(n) ?? undefined);
    expect(read('')).toEqual(DEFAULT_QUERY);
    expect(read('sort=drop%20table&dir=sideways&size=7&page=-2&ind=0')).toEqual(DEFAULT_QUERY);
    expect(read('page=2.5').page).toBe(1);
    expect(read('sort=name')).toMatchObject({ sort: 'name', dir: 'asc' });
    expect(read('sort=last')).toMatchObject({ sort: 'last', dir: 'desc' });
    expect(read('f=1&club=1')).toMatchObject({ individuals: false, clubs: true });
    expect(read(`q=${'x'.repeat(300)}`).search).toHaveLength(100);
  });

  it('builds links that keep the options and leave out the defaults', () => {
    expect(listHref('all', DEFAULT_QUERY)).toBe('/admin/orders?status=all');
    expect(listHref('paid', { ...DEFAULT_QUERY, clubs: false, search: 'sam', size: 25, page: 3, sort: 'name', dir: 'asc' })).toBe(
      '/admin/orders?status=paid&f=1&ind=1&q=sam&sort=name&dir=asc&size=25&page=3',
    );
  });

  it('answers bad options with the default list, not an error', async () => {
    const a = await setup();
    const order = await placeOrder();
    const res = await a.get("/admin/orders?status=all&sort=x'&size=0&page=abc&dir=up");
    expect(res.status).toBe(200);
    expect(refs(await res.text())).toEqual([order]);
    expect((await a.get('/admin/orders?status=nonsense')).status).toBe(404); // an unknown status stays a 404, as before
  });
});
