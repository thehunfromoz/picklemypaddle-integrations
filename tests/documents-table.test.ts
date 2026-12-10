/**
 * SCRUM-124: the admin Documents page: a table with search, sorting, kinds, a date range and paging, in the
 * shared admin table pattern (src/admin/table.ts). Documents are inserted directly (a frozen snapshot, as
 * issued) so the page's behaviour can be checked at any size.
 *
 *  AC1  columns, links, credit notes as a minus      AC6  everything in the address, bad values ignored
 *  AC2  newest first; sort both ways; numbers in      AC7  no cap: 520 documents, the oldest is reachable
 *       numeric order                                 AC8  heading and note stay; empty and no-match states
 *  AC3  Rows 3/10/25/50/100, default 25, pager       AC9  smoke documents hidden
 *  AC4  search: number, reference, buyer; literal     AC10 issued documents are only read
 *       % and _; an erased name never matches
 *  AC5  kinds and a date range
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createBatch, createClub } from '../src/clubs/clubs.js';
import type { DocumentKind } from '../src/documents/documents.js';
import { makeAdmin, type TestAdmin } from './helpers/admin.js';
import { makeApp, orderForm, post, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => {
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

async function setup(): Promise<TestAdmin> {
  t = await makeApp();
  t.clock.now = new Date('2026-12-08T01:00:00Z');
  return makeAdmin(t);
}
async function placeOrder(name = 'Test Player', email?: string): Promise<string> {
  const res = await post(t, await orderForm(t, { overrides: { name }, ...(email ? { email } : {}) }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { reference: string }).reference;
}

let seq = 0;
interface Seed { number: string; kind?: DocumentKind; on?: string; total?: number; gst?: number; buyer?: string; order?: string; batch?: string; refersTo?: string }
/** Inserts a document as issued (a frozen snapshot with the buyer's name). */
async function seed(o: Seed): Promise<void> {
  const kind = o.kind ?? (o.number.includes('-CN-') ? 'credit_note' : 'invoice');
  const on = o.on ?? '2026-12-01';
  const orderId = o.order ? ((await t.db.query<{ id: string }>('SELECT id FROM orders WHERE reference = $1', [o.order])).rows[0]!.id) : null;
  const refersTo = o.refersTo ? ((await t.db.query<{ id: string }>('SELECT id FROM documents WHERE number = $1', [o.refersTo])).rows[0]!.id) : null;
  const snapshot = JSON.stringify({ number: o.number, kind, buyer: { name: o.buyer ?? 'A Buyer' } });
  await t.db.query(
    `INSERT INTO documents (number, kind, order_id, batch_id, refers_to, issued_on, issued_at, total_cents, gst_cents, snapshot, snapshot_sha256)
     VALUES ($1, $2, $3, $4, $5, $6::date, ($6::date + time '01:00' + $7 * interval '1 minute'), $8, $9, $10, 'x')`,
    [o.number, kind, orderId, o.batch ?? null, refersTo, on, seq++, o.total ?? 6000, o.gst ?? 545, snapshot],
  );
}
const page = async (a: TestAdmin, query = '') => (await a.get(`/admin/documents${query}`)).text();
/** The document numbers in the table, top to bottom (not the "Refers to" links). */
const numbers = (html: string) => [...html.matchAll(/data-testid="document-row">\s*<td><a href="\/admin\/documents\/([^"]+)">/g)].map((m) => m[1]!);
const countLine = (html: string) => /Page (\d+) of (\d+) · (\d+) rows?/.exec(html)?.slice(1).map(Number);

describe('AC1, AC8: the table', () => {
  it('has the columns, links, and a minus on credit notes', async () => {
    const a = await setup();
    const order = await placeOrder('Sam Smasher');
    const c = await createClub(t.db, { name: 'Newtown Picklers', billingName: 'Jo', billingEmail: 'jo@test.picklemypaddle.com', billingAddress: '1 Court St', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
    const b = await createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-01', paddleCount: 4, notes: null, now: t.clock.now });
    await seed({ number: 'PMP-INV-0001', kind: 'receipt', order, buyer: 'Sam Smasher', total: 6000, gst: 545, on: '2026-12-02' });
    await seed({ number: 'PMP-INV-0002', kind: 'invoice', batch: b.id, buyer: 'Newtown Picklers', total: 24000, gst: 2182, on: '2026-12-03' });
    await seed({ number: 'PMP-CN-0001', kind: 'credit_note', batch: b.id, buyer: 'Newtown Picklers', total: 5000, gst: 455, on: '2026-12-04', refersTo: 'PMP-INV-0002' });
    const html = await page(a);
    expect(html).toContain('<h1>Receipts, invoices and credit notes</h1>');
    expect(html).toContain('a document is never edited after issue');
    for (const col of ['Number', 'Type', 'Date of issue', 'For', 'Buyer', 'Total', 'GST', 'Refers to']) expect(html).toContain(`>${col}`);
    expect(html).toContain('<td><a href="/admin/documents/PMP-INV-0001">PMP-INV-0001</a></td>');
    expect(html).toContain(`<a href="/admin/orders/${order}">${order}</a>`);
    expect(html).toContain(`<a href="/admin/batches/${b.reference}">${b.reference}</a>`);
    expect(html).toMatch(/PMP-INV-0001[\s\S]*?<td>Receipt<\/td>\s*<td>2 December 2026<\/td>[\s\S]*?<td>Sam Smasher<\/td>\s*<td class="num">A\$60<\/td>\s*<td class="num">A\$5\.45<\/td>/);
    expect(html).toMatch(/PMP-CN-0001[\s\S]*?<td>Credit note<\/td>[\s\S]*?<td class="num">−A\$50<\/td>[\s\S]*?<a href="\/admin\/documents\/PMP-INV-0002">PMP-INV-0002<\/a><\/td>/);
    expect(html).toContain('<div class="scroll" role="region" aria-label="Documents" tabindex="0" data-testid="documents-scroll">');
  });

  it('says there are none yet, and the page still has its heading and note (AC8)', async () => {
    const a = await setup();
    const html = await page(a);
    expect(html).toContain('No documents yet: the first receipt is issued when an order is paid.');
    expect(html).toContain('<h1>Receipts, invoices and credit notes</h1>');
    expect(html).not.toContain('data-testid="documents-table"');
  });

  it('says nothing matches, not "no documents yet", for a search or filter with no match (AC8)', async () => {
    const a = await setup();
    await seed({ number: 'PMP-INV-0001' });
    for (const q of ['?q=zzz', '?f=1&receipt=1', '?from=2030-01-01']) {
      const html = await page(a, q);
      expect(html, q).toContain('No documents match.');
      expect(html, q).not.toContain('No documents yet');
    }
  });

  it('shows the buyer as issued, escaped (AC1)', async () => {
    const a = await setup();
    await seed({ number: 'PMP-INV-0001', buyer: '<script>alert(1)</script> & Co' });
    const html = await page(a);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; Co');
    expect(html).not.toContain('<script>alert(1)');
  });
});

describe('AC2: newest first, and sorting', () => {
  it('lists newest first by default; the same day goes newest issued first', async () => {
    const a = await setup();
    await seed({ number: 'PMP-INV-0001', on: '2026-12-01' });
    await seed({ number: 'PMP-INV-0002', on: '2026-12-03' });
    await seed({ number: 'PMP-INV-0003', on: '2026-12-02' });
    await seed({ number: 'PMP-INV-0004', on: '2026-12-03' });
    expect(numbers(await page(a))).toEqual(['PMP-INV-0004', 'PMP-INV-0002', 'PMP-INV-0003', 'PMP-INV-0001']);
  });

  it('numbers sort numerically within their own sequence, not as text', async () => {
    const a = await setup();
    for (const n of ['PMP-INV-0009', 'PMP-INV-0010', 'PMP-INV-9999', 'PMP-INV-10000', 'PMP-CN-0002', 'PMP-CN-0010', 'PMP-CN-0001']) await seed({ number: n });
    expect(numbers(await page(a, '?sort=number&dir=asc'))).toEqual(['PMP-INV-0009', 'PMP-INV-0010', 'PMP-INV-9999', 'PMP-INV-10000', 'PMP-CN-0001', 'PMP-CN-0002', 'PMP-CN-0010']);
    expect(numbers(await page(a, '?sort=number&dir=desc'))).toEqual(['PMP-CN-0010', 'PMP-CN-0002', 'PMP-CN-0001', 'PMP-INV-10000', 'PMP-INV-9999', 'PMP-INV-0010', 'PMP-INV-0009']);
  });

  it('every sortable column sorts both ways, and a click on the current one reverses it', async () => {
    const a = await setup();
    const order = await placeOrder();
    await seed({ number: 'PMP-INV-0001', kind: 'receipt', total: 6000, gst: 545, on: '2026-12-02', order });
    await seed({ number: 'PMP-INV-0002', kind: 'invoice', total: 30000, gst: 2727, on: '2026-12-01' });
    await seed({ number: 'PMP-CN-0001', kind: 'credit_note', total: 1000, gst: 91, on: '2026-12-03' });
    const by = async (sort: string, dir: string) => numbers(await page(a, `?sort=${sort}&dir=${dir}`));
    expect(await by('kind', 'asc')).toEqual(['PMP-CN-0001', 'PMP-INV-0002', 'PMP-INV-0001']);
    expect(await by('kind', 'desc')).toEqual(['PMP-INV-0001', 'PMP-INV-0002', 'PMP-CN-0001']);
    expect(await by('issued', 'asc')).toEqual(['PMP-INV-0002', 'PMP-INV-0001', 'PMP-CN-0001']);
    expect(await by('issued', 'desc')).toEqual(['PMP-CN-0001', 'PMP-INV-0001', 'PMP-INV-0002']);
    // As the page shows it: a credit note is a minus, so it is the smallest total.
    expect(await by('total', 'asc')).toEqual(['PMP-CN-0001', 'PMP-INV-0001', 'PMP-INV-0002']);
    expect(await by('total', 'desc')).toEqual(['PMP-INV-0002', 'PMP-INV-0001', 'PMP-CN-0001']);
    expect(await by('gst', 'asc')).toEqual(['PMP-CN-0001', 'PMP-INV-0001', 'PMP-INV-0002']);
    expect(await by('gst', 'desc')).toEqual(['PMP-INV-0002', 'PMP-INV-0001', 'PMP-CN-0001']);
    // Reference: two documents with references sort both ways, and one with none goes last either way.
    const second = await placeOrder('Second Buyer', 'second@test.picklemypaddle.com');
    await seed({ number: 'PMP-INV-0003', kind: 'invoice', total: 100, gst: 9, on: '2026-12-04', order: second });
    const refs = [order, second].sort();
    const idOf = async (ref: string) => (await t.db.query<{ number: string }>('SELECT d.number FROM documents d JOIN orders o ON o.id = d.order_id WHERE o.reference = $1', [ref])).rows[0]!.number;
    const [lo, hi] = [await idOf(refs[0]!), await idOf(refs[1]!)];
    expect(await by('reference', 'asc')).toEqual([lo, hi, expect.any(String), expect.any(String)]);
    expect(await by('reference', 'desc')).toEqual([hi, lo, expect.any(String), expect.any(String)]);
    expect((await by('reference', 'asc')).slice(2).sort()).toEqual(['PMP-CN-0001', 'PMP-INV-0002']);
    expect((await by('reference', 'desc')).slice(2).sort()).toEqual(['PMP-CN-0001', 'PMP-INV-0002']);
    // The headings link to the sort and reverse the current one.
    const html = await page(a, '?sort=total&dir=asc');
    expect(html).toContain('<th scope="col" class="num" aria-sort="ascending"><a href="/admin/documents?sort=total&amp;dir=desc">Total ▲</a></th>');
    expect(html).toContain('<a href="/admin/documents?sort=number&amp;dir=asc">Number</a>');
    expect(html).toContain('<a href="/admin/documents">Date of issue</a>'); // back to the default, newest first
    const fresh = await page(a);
    expect(fresh).toContain('aria-sort="descending"><a href="/admin/documents?sort=issued&amp;dir=asc">Date of issue ▼</a>'); // one click reverses the default
  });
});

describe('AC3: Rows and pages', () => {
  it('shows 25 a page by default with the shared Rows choices and a pager', async () => {
    const a = await setup();
    for (let i = 1; i <= 28; i++) await seed({ number: `PMP-INV-${String(i).padStart(4, '0')}` });
    const one = await page(a);
    expect(numbers(one)).toHaveLength(25);
    expect(countLine(one)).toEqual([1, 2, 28]);
    expect(one).toMatch(/<select name="size" aria-label="Documents: rows per page" data-testid="documents-rows"><option value="3">3<\/option><option value="10">10<\/option><option value="25" selected>25<\/option><option value="50">50<\/option><option value="100">100<\/option><\/select>/);
    expect(one).toContain('<li><a href="/admin/documents?page=2">Next</a></li>');
    const two = await page(a, '?page=2');
    expect(numbers(two)).toHaveLength(3);
    expect(new Set([...numbers(one), ...numbers(two)]).size).toBe(28);
    expect(two).toContain('<li><a href="/admin/documents">Previous</a></li>');
    expect(two).not.toContain('>Next</a>');
  });

  it('honours each Rows choice, and a page past the end shows the last page', async () => {
    const a = await setup();
    for (let i = 1; i <= 28; i++) await seed({ number: `PMP-INV-${String(i).padStart(4, '0')}` });
    for (const [size, shown, pages] of [[3, 3, 10], [10, 10, 3], [25, 25, 2], [50, 28, 1], [100, 28, 1]] as const) {
      const html = await page(a, `?size=${size}`);
      expect(numbers(html), `size ${size}`).toHaveLength(shown);
      expect(countLine(html), `size ${size}`).toEqual([1, pages, 28]);
    }
    const past = await page(a, '?size=10&page=99');
    expect(countLine(past)).toEqual([3, 3, 28]);
    expect(numbers(past)).toHaveLength(8);
  });

  it('keeps the kinds, search, dates and sort in the pager and the Rows form, and starts Rows again at page 1 (AC6)', async () => {
    const a = await setup();
    for (let i = 1; i <= 12; i++) await seed({ number: `PMP-INV-${String(i).padStart(4, '0')}`, buyer: 'Sam Smasher', on: '2026-11-15' });
    const html = await page(a, '?f=1&invoice=1&q=sam&from=2026-11-01&to=2026-11-30&sort=number&dir=asc&size=10');
    expect(html).toContain('<li><a href="/admin/documents?f=1&amp;invoice=1&amp;q=sam&amp;from=2026-11-01&amp;to=2026-11-30&amp;sort=number&amp;dir=asc&amp;size=10&amp;page=2">Next</a></li>');
    const foot = html.slice(html.indexOf('<div class="table-foot">'));
    for (const [k, v] of [['f', '1'], ['invoice', '1'], ['q', 'sam'], ['from', '2026-11-01'], ['to', '2026-11-30'], ['sort', 'number'], ['dir', 'asc']]) {
      expect(foot, k).toContain(`<input type="hidden" name="${k}" value="${v}">`);
    }
    expect(foot).not.toContain('name="page"');
    expect(foot).not.toContain('<input type="hidden" name="size"');
    // The top form keeps the page size too.
    const top = html.slice(html.indexOf('<form class="list-options"'), html.indexOf('</form>'));
    expect(top).toContain('<input type="hidden" name="size" value="10">');
    expect(top).toContain('<input type="hidden" name="sort" value="number">');
    expect(top).toContain('name="q" value="sam"');
    expect(top).toMatch(/name="invoice" value="1" data-testid="kind-invoice" checked/);
    expect(top).not.toMatch(/data-testid="kind-receipt" checked/);
  });
});

describe('AC4: search', () => {
  async function searchable() {
    const a = await setup();
    const sam = await placeOrder('Sam Smasher');
    const kim = await placeOrder('Kim  Dinker', 'kim@test.picklemypaddle.com');
    await seed({ number: 'PMP-INV-0001', order: sam, buyer: 'Sam Smasher' });
    await seed({ number: 'PMP-INV-0002', order: kim, buyer: 'Kim  Dinker' }); // two spaces, as typed
    await seed({ number: 'PMP-INV-0012', buyer: '100% Pickle_Club' });
    return { a, sam, kim };
  }

  it('matches part of a number, an order reference or a name, whatever the case or spacing', async () => {
    const { a, sam } = await searchable();
    expect(numbers(await page(a, '?q=INV-0001'))).toEqual(['PMP-INV-0001']);
    expect(numbers(await page(a, '?q=inv-001')).sort()).toEqual(['PMP-INV-0012']);
    expect(numbers(await page(a, `?q=${sam.slice(4).toLowerCase()}`))).toEqual(['PMP-INV-0001']);
    expect(numbers(await page(a, `?q=${sam}`))).toEqual(['PMP-INV-0001']);
    expect(numbers(await page(a, '?q=sMaSh'))).toEqual(['PMP-INV-0001']);
    expect(numbers(await page(a, '?q=kim+dinker'))).toEqual(['PMP-INV-0002']); // one space finds the two-space name
    expect(numbers(await page(a, '?q=++kim++'))).toEqual(['PMP-INV-0002']);
  });

  it('matches a club batch by its reference', async () => {
    const a = await setup();
    const c = await createClub(t.db, { name: 'Newtown Picklers', billingName: 'Jo', billingEmail: 'jo@test.picklemypaddle.com', billingAddress: '1 Court St', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
    const b = await createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-01', paddleCount: 4, notes: null, now: t.clock.now });
    await seed({ number: 'PMP-INV-0001', batch: b.id, buyer: 'Newtown Picklers' });
    await seed({ number: 'PMP-INV-0002' });
    expect(numbers(await page(a, `?q=${b.reference}`))).toEqual(['PMP-INV-0001']);
    expect(numbers(await page(a, '?q=newtown'))).toEqual(['PMP-INV-0001']);
  });

  it('takes % and _ as themselves, not as wildcards', async () => {
    const { a } = await searchable();
    expect(numbers(await page(a, '?q=%25'))).toEqual(['PMP-INV-0012']); // only the buyer with a % in its name
    expect(numbers(await page(a, '?q=_'))).toEqual(['PMP-INV-0012']);
    expect(numbers(await page(a, '?q=100%25%20pickle_'))).toEqual(['PMP-INV-0012']);
    expect(numbers(await page(a, '?q=pickle%25club'))).toEqual([]); // % does not mean "anything"
    expect(numbers(await page(a, '?q=%5C'))).toEqual([]);
  });

  it('never finds a customer who was erased by name, but still by number and reference', async () => {
    const { a, sam } = await searchable();
    await t.db.query(`UPDATE orders SET erased_at = now() WHERE reference = $1`, [sam]);
    expect(numbers(await page(a, '?q=smasher'))).toEqual([]);
    expect(numbers(await page(a, '?q=sam+smasher'))).toEqual([]);
    expect(numbers(await page(a, '?q=INV-0001'))).toEqual(['PMP-INV-0001']);
    expect(numbers(await page(a, `?q=${sam}`))).toEqual(['PMP-INV-0001']);
    // The row says so, and does not show the name.
    const html = await page(a, `?q=${sam}`);
    expect(html).toContain('<span class="small">Erased</span>');
    expect(html).not.toContain('Sam Smasher');
  });

  it('a search of up to 100 characters; longer is cut, never an error', async () => {
    const { a } = await searchable();
    const res = await a.get(`/admin/documents?q=${'x'.repeat(5000)}`);
    expect(res.status).toBe(200);
  });
});

describe('AC5: kinds and the date range', () => {
  async function mixed() {
    const a = await setup();
    await seed({ number: 'PMP-INV-0001', kind: 'receipt', on: '2026-10-31' });
    await seed({ number: 'PMP-INV-0002', kind: 'invoice', on: '2026-11-01' });
    await seed({ number: 'PMP-CN-0001', kind: 'credit_note', on: '2026-11-30' });
    await seed({ number: 'PMP-INV-0003', kind: 'receipt', on: '2026-12-01' });
    return a;
  }

  it('every kind is on by default; each box filters; none ticked shows none', async () => {
    const a = await mixed();
    expect(numbers(await page(a))).toHaveLength(4);
    expect(numbers(await page(a, '?f=1&receipt=1')).sort()).toEqual(['PMP-INV-0001', 'PMP-INV-0003']);
    expect(numbers(await page(a, '?f=1&invoice=1'))).toEqual(['PMP-INV-0002']);
    expect(numbers(await page(a, '?f=1&credit=1'))).toEqual(['PMP-CN-0001']);
    expect(numbers(await page(a, '?f=1&invoice=1&credit=1')).sort()).toEqual(['PMP-CN-0001', 'PMP-INV-0002']);
    const none = await page(a, '?f=1');
    expect(numbers(none)).toEqual([]);
    expect(none).toContain('No documents match.');
    expect(none).not.toMatch(/data-testid="kind-[a-z]+" checked/);
  });

  it('a date range includes both days', async () => {
    const a = await mixed();
    expect(numbers(await page(a, '?from=2026-11-01&to=2026-11-30&sort=issued&dir=asc'))).toEqual(['PMP-INV-0002', 'PMP-CN-0001']);
    expect(numbers(await page(a, '?from=2026-11-30'))).toEqual(['PMP-INV-0003', 'PMP-CN-0001']);
    expect(numbers(await page(a, '?to=2026-10-31'))).toEqual(['PMP-INV-0001']);
    expect(numbers(await page(a, '?from=2026-11-01&to=2026-11-01'))).toEqual(['PMP-INV-0002']);
  });

  it('a "from" after the "to" says so and shows nothing; a date that is not real is ignored', async () => {
    const a = await mixed();
    const html = await page(a, '?from=2026-12-01&to=2026-11-01');
    expect(html).toContain('data-testid="range-reversed"');
    expect(html).toContain('No documents match.');
    expect(numbers(await page(a, '?from=2026-02-30&to=nonsense'))).toHaveLength(4);
    expect(await page(a, '?from=2026-02-30')).not.toContain('range-reversed');
  });

  it('kinds, search and dates combine', async () => {
    const a = await mixed();
    expect(numbers(await page(a, '?f=1&receipt=1&invoice=1&from=2026-11-01&q=inv'))).toEqual(['PMP-INV-0003', 'PMP-INV-0002']);
  });
});

describe('AC6: bad values never make an error page', () => {
  it('ignores a sort, direction, size, page, kind or date it does not know, and quotes in the search', async () => {
    const a = await setup();
    await seed({ number: 'PMP-INV-0001' });
    for (const q of [
      "?sort=x'&dir=up&size=0&page=abc", '?sort=number;drop table documents', '?size=-5&page=-2', '?page=99999999999999999999', "?q='%20or%201=1--",
      '?from=2026-13-45&to=%00', '?f=1&receipt=zzz', '?sort[]=a&size[]=1', '?q=%00', `?q=${encodeURIComponent('"; select pg_sleep(5); --')}`,
    ]) {
      const res = await a.get(`/admin/documents${q}`);
      expect(res.status, q).toBe(200);
    }
    expect(await t.db.query('SELECT count(*)::int AS n FROM documents').then((r) => r.rows[0]!.n)).toBe(1);
  });
});

describe('AC9: smoke-test documents are hidden', () => {
  it('never lists a document of a smoke order', async () => {
    const a = await setup();
    const real = await placeOrder('Sam Smasher');
    const smoke = await placeOrder('Smoke Test', 'smoke+run1@example.com');
    await seed({ number: 'PMP-INV-0001', order: real });
    await seed({ number: 'PMP-INV-0002', order: smoke });
    expect(numbers(await page(a))).toEqual(['PMP-INV-0001']);
    expect(countLine(await page(a))).toEqual([1, 1, 1]);
    expect(numbers(await page(a, `?q=${smoke}`))).toEqual([]);
  });
});

describe('AC7, AC10: no cap, and nothing is changed', () => {
  it('pages through all 520 documents: the oldest is reachable, and listing changes nothing', async () => {
    const a = await setup();
    await t.db.query(
      `INSERT INTO documents (number, kind, issued_on, issued_at, total_cents, gst_cents, snapshot, snapshot_sha256)
       SELECT 'PMP-INV-' || lpad(g::text, 4, '0'), 'invoice', (timestamptz '2026-01-01' + g * interval '10 hours')::date, timestamptz '2026-01-01' + g * interval '10 hours',
              6000, 545, json_build_object('number', 'PMP-INV-' || lpad(g::text, 4, '0'), 'buyer', json_build_object('name', 'Buyer ' || g))::text, 'hash-' || g
         FROM generate_series(1, 520) g`,
    );
    const before = (await t.db.query<{ h: string }>(`SELECT md5(string_agg(number || kind || snapshot || snapshot_sha256 || total_cents::text, '|' ORDER BY id)) AS h FROM documents`)).rows[0]!.h;

    const first = await page(a);
    expect(countLine(first)).toEqual([1, 21, 520]);
    expect(numbers(first)[0]).toBe('PMP-INV-0520');
    expect(first).toContain('href="/admin/documents?page=21">21</a>'); // the last page is one click away
    const last = await page(a, '?page=21');
    expect(countLine(last)).toEqual([21, 21, 520]);
    expect(numbers(last)).toHaveLength(20);
    expect(numbers(last).at(-1)).toBe('PMP-INV-0001'); // the oldest, past the old 500-row cap

    // Every document is reached exactly once across the pages, at 100 a page too.
    const seen: string[] = [];
    for (let p = 1; p <= 6; p++) seen.push(...numbers(await page(a, `?size=100&page=${p}`)));
    expect(seen).toHaveLength(520);
    expect(new Set(seen).size).toBe(520);
    // And the documents beyond 500 are found by search.
    expect(countLine(await page(a, '?q=buyer+1'))).toEqual([1, 5, 111]); // Buyer 1, 10 to 19 and 100 to 199
    expect(numbers(await page(a, '?q=buyer+1&sort=number&dir=asc'))[0]).toBe('PMP-INV-0001');
    expect(countLine(await page(a, '?q=INV-0001'))).toEqual([1, 1, 1]);

    const after = (await t.db.query<{ h: string }>(`SELECT md5(string_agg(number || kind || snapshot || snapshot_sha256 || total_cents::text, '|' ORDER BY id)) AS h FROM documents`)).rows[0]!.h;
    expect(after).toBe(before);
  });
});
