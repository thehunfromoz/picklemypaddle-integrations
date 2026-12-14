/**
 * SCRUM-86: the ledger for the accountant.
 *  AC1 cash basis, entries never edited, only reversed with a reason.
 *  AC2 automatic entries: income and fee per Stripe payment (once, however it arrives), refunds,
 *      manual club payments; what was there before is backfilled.
 *  AC3 expenses entered in admin.
 *  AC4/AC7 payouts listed apart; a check for Stripe lines with no entry.
 *  AC5 the CSVs for a financial year.  AC6 no personal data; untouched by erasure and retention.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createBatch, createClub, findBatch, invoiceBatch } from '../src/clubs/clubs.js';
import { recordClubPayment, recordClubRefund } from '../src/clubs/payments.js';
import { loadConfig } from '../src/config.js';
import { startJobs } from '../src/jobs.js';
import { ledgerCsv, summaryCsv } from '../src/ledger/csv.js';
import { addExpense, DEFAULT_EXPENSE_CATEGORIES, entriesOfYear, financialYearOf, LedgerError, reverseEntry, syncLedger, type ExpenseInput, type LedgerEntry } from '../src/ledger/ledger.js';
import { checkAgainstStripe, sydneyMidnight } from '../src/ledger/stripe-check.js';
import { eraseCustomer, planErasure } from '../src/orders/erasure.js';
import { runRetention } from '../src/orders/retention.js';
import { transitionOrder } from '../src/orders/transitions.js';
import { pollEvents } from '../src/payments/payments.js';
import { processOutbox } from '../src/email/outbox.js';
import type { EmailMessage } from '../src/email/sender.js';
import { DEFAULT_SELLER } from '../src/documents/documents.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, orderForm, post, SITE, type TestApp } from './helpers/app.js';
import { fakeStripe, type FakeStripe } from './helpers/fake-stripe.js';

let t: TestApp;
let stripe: FakeStripe;
afterEach(async () => t?.close());

const NOT_REGISTERED = { gstRegisteredFrom: null };
const BY = 'attila@test.picklemypaddle.com';
const EMAIL = 'pat.payer@test.picklemypaddle.com';
const CLUB_EMAIL = 'jo@test.picklemypaddle.com';

async function setup(at = '2026-11-02T01:00:00Z') {
  const opts: { clock?: { now: Date } } = {};
  stripe = fakeStripe(opts);
  t = await makeApp({ stripe });
  opts.clock = t.clock;
  t.clock.now = new Date(at);
}
const deps = () => ({ db: t.db, isProduction: false, now: t.clock.now });
const sync = (tax: { gstRegisteredFrom: string | null } = NOT_REGISTERED) => syncLedger(t.db, tax, t.clock.now);
const api = (path: string, body: unknown) =>
  t.app.request(`/api/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { Origin: SITE, 'Content-Type': 'application/json' } });
const all = async () => (await t.db.query<Record<string, unknown>>('SELECT * FROM ledger_entries ORDER BY id')).rows;
const entries = async (fy = 2026) => entriesOfYear(t.db, fy);
const brief = (list: LedgerEntry[]) => list.map((e) => [e.kind, e.category, e.grossCents, e.gstCents]);

/** An order accepted and paid by card: A$60 + A$11.70 postage. */
async function paidOrder(email = EMAIL) {
  const { reference, statusToken } = (await (await post(t, await orderForm(t, { email }))).json()) as { reference: string; statusToken: string };
  await transitionOrder(deps(), { reference, to: 'accepted', actor: 'admin' });
  await api('orders/pay', { token: statusToken });
  const sessionId = [...stripe.sessions.keys()].at(-1)!;
  stripe.pay(sessionId);
  await api('orders/paid', { sessionId });
  const pi = (await t.db.query<{ payment_intent_id: string }>('SELECT payment_intent_id FROM payments ORDER BY id DESC LIMIT 1')).rows[0]!.payment_intent_id;
  return { reference, pi, sessionId };
}
const fee = (cents: number) => stripe.feeFor(cents);

const seller = { ...DEFAULT_SELLER, payId: 'payments@picklemypaddle.com' };
async function invoicedBatch(paddles = 2, gstRegisteredFrom: string | null = null) {
  const club = await createClub(t.db, { name: 'Inner West PC', billingName: 'Jo Treasurer', billingEmail: CLUB_EMAIL, billingAddress: '1 Court St', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  const batch = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-11-02', paddleCount: paddles, notes: null, now: t.clock.now });
  await invoiceBatch({ db: t.db, seller: { ...seller, gstRegisteredFrom }, isProduction: false, now: t.clock.now, payByCard: true }, { reference: batch.reference, unchangedCount: 0 });
  return (await findBatch(t.db, batch.reference))!;
}

const expense = (over: Partial<ExpenseInput> = {}): ExpenseInput => ({
  date: '2026-11-01', supplier: 'Grit Supplies', category: 'Materials (grit, tape)', description: 'Grit, 5 kg', amountCents: 11000, gstCents: 0,
  method: 'card', receiptKept: true, receiptLocation: 'Blue folder', ...over,
});
const add = (over: Partial<ExpenseInput> = {}, tax: { gstRegisteredFrom: string | null } = NOT_REGISTERED) =>
  addExpense(t.db, expense(over), { categories: DEFAULT_EXPENSE_CATEGORIES, tax, by: BY, now: t.clock.now });

describe('AC2: automatic entries from Stripe', () => {
  it('one income and one fee per payment, however often it arrives, with the order reference only', async () => {
    await setup();
    const { reference, pi, sessionId } = await paidOrder();
    await api('orders/paid', { sessionId });
    await pollEvents(t.payments!);
    expect(await sync()).toBe(2);
    expect(await sync()).toBe(0);
    expect(await entries()).toMatchObject([
      { kind: 'income', category: 'Direct orders', date: '2026-11-02', method: 'card', grossCents: 7170, gstCents: 0, reference, source: pi, enteredBy: 'system' },
      { kind: 'fee', category: 'Payment fees', grossCents: -fee(7170), gstCents: 0, reference, source: pi },
    ]);
  });

  it('a fee Stripe hadn’t worked out yet gets its entry later, once', async () => {
    await setup();
    stripe.feePending = true;
    await paidOrder();
    expect(await sync()).toBe(1);
    stripe.feePending = false;
    await pollEvents(t.payments!);
    expect(await sync()).toBe(1);
    expect(brief(await entries())).toEqual([['income', 'Direct orders', 7170, 0], ['fee', 'Payment fees', -fee(7170), 0]]);
  });

  it('partial and repeated refunds: one negative entry for each, dated when it happened', async () => {
    await setup();
    const { pi, reference } = await paidOrder();
    await sync();
    t.clock.now = new Date('2026-11-05T01:00:00Z');
    stripe.refund(pi, 1000);
    await pollEvents(t.payments!);
    await pollEvents(t.payments!);
    t.clock.now = new Date('2026-11-09T01:00:00Z');
    stripe.refund(pi, 6170);
    await pollEvents(t.payments!);
    await sync();
    await sync();
    expect((await entries()).filter((e) => e.kind === 'refund')).toMatchObject([
      { date: '2026-11-05', grossCents: -1000, reference, category: 'Direct orders' },
      { date: '2026-11-09', grossCents: -6170, reference },
    ]);
  });

  it('a payment that wasn’t applied is still money in, and each refund of it is recorded once', async () => {
    await setup();
    const { reference, statusToken } = (await (await post(t, await orderForm(t))).json()) as { reference: string; statusToken: string };
    await transitionOrder(deps(), { reference, to: 'accepted', actor: 'admin' });
    await api('orders/pay', { token: statusToken });
    const sessionId = [...stripe.sessions.keys()].at(-1)!;
    stripe.pay(sessionId, { amount: 100 });
    await api('orders/paid', { sessionId });
    await sync();
    const pi = (await t.db.query<{ payment_intent_id: string }>('SELECT payment_intent_id FROM payments')).rows[0]!.payment_intent_id;
    stripe.refund(pi, 40);
    await pollEvents(t.payments!);
    await sync();
    stripe.refund(pi, 60);
    await pollEvents(t.payments!);
    await sync();
    await sync();
    const list = await entries();
    expect(list.filter((e) => e.kind !== 'fee').map((e) => [e.kind, e.grossCents])).toEqual([['income', 100], ['refund', -40], ['refund', -60]]);
    expect(list[0]!.description).toContain('not applied');
  });

  it('GST: none before registration; from it, the receipt’s share, on the refund too', async () => {
    await setup();
    const t2 = { gstRegisteredFrom: '2026-11-01' };
    const registered = { ...t.payments!, seller: { ...DEFAULT_SELLER, gstRegisteredFrom: '2026-11-01' } };
    const { reference, statusToken } = (await (await post(t, await orderForm(t))).json()) as { reference: string; statusToken: string };
    await transitionOrder(deps(), { reference, to: 'accepted', actor: 'admin' });
    await api('orders/pay', { token: statusToken });
    stripe.pay([...stripe.sessions.keys()].at(-1)!);
    await pollEvents(registered);
    const pi = (await t.db.query<{ payment_intent_id: string }>('SELECT payment_intent_id FROM payments')).rows[0]!.payment_intent_id;
    stripe.refund(pi, 7170);
    await pollEvents(registered);
    await sync(t2);
    expect((await entries()).filter((e) => e.kind !== 'fee').map((e) => [e.kind, e.grossCents, e.gstCents])).toEqual([['income', 7170, 652], ['refund', -7170, -652]]);
  });
});

describe('AC2: club money', () => {
  it('a PayID payment and a refund by hand, with the club’s name and the GST share of its invoice', async () => {
    await setup();
    const tax = { gstRegisteredFrom: '2026-11-01' };
    const b = await invoicedBatch(2, '2026-11-01'); // A$108 + A$10.80 GST
    await recordClubPayment(t.db, { batchReference: b.reference, amountCents: 11880, method: 'payid', paidOn: '2026-11-02', reference: null, by: BY, now: t.clock.now });
    await recordClubRefund(t.db, { batchReference: b.reference, amountCents: 5940, method: 'cash', refundedOn: '2026-11-02', reference: null, by: BY, now: t.clock.now });
    await sync(tax);
    await sync(tax);
    expect(await entries()).toMatchObject([
      { kind: 'income', category: 'Club batches', method: 'bank', grossCents: 11880, gstCents: 1080, reference: b.reference, source: b.invoice!.number },
      { kind: 'refund', category: 'Club batches', method: 'cash', grossCents: -5940, gstCents: -540, reference: b.reference },
    ]);
    expect((await entries())[0]!.description).toContain('Inner West PC');
    expect(JSON.stringify(await all())).not.toMatch(/Jo Treasurer|jo@|Court St/);
  });

  it('a card payment on an invoice: one income (not two), its fee, and a refund from Stripe', async () => {
    await setup();
    const b = await invoicedBatch(2);
    const sent: EmailMessage[] = [];
    await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: [CLUB_EMAIL], siteUrl: SITE, adminUrl: 'https://admin.test' }, now: () => t.clock.now });
    const number = b.invoice!.number;
    const token = new RegExp(`/club/invoice\\?n=${number}#([A-Za-z0-9_-]{43})`).exec(sent.find((m) => m.subject.includes(number))!.text)![1]!;
    expect((await api('clubs/pay', { token, number })).status).toBe(200);
    stripe.pay([...stripe.sessions.keys()].at(-1)!);
    await pollEvents(t.payments!);
    const pi = (await t.db.query<{ payment_intent_id: string }>('SELECT payment_intent_id FROM payments')).rows[0]!.payment_intent_id;
    stripe.refund(pi, 800);
    await pollEvents(t.payments!);
    await sync();
    await sync();
    expect(brief(await entries())).toEqual([['income', 'Club batches', 10800, 0], ['fee', 'Payment fees', -fee(10800), 0], ['refund', 'Club batches', -800, 0]]);
  });
});

describe('AC1 and AC3: expenses and reversals', () => {
  it('records an expense as money out, with its supplier and where the receipt is', async () => {
    await setup();
    await add();
    expect(await entries()).toMatchObject([{
      kind: 'expense', date: '2026-11-01', category: 'Materials (grit, tape)', description: 'Grit, 5 kg', supplier: 'Grit Supplies', method: 'card',
      grossCents: -11000, gstCents: 0, source: 'manual', receiptKept: true, receiptLocation: 'Blue folder', enteredBy: BY,
    }]);
  });

  it('GST paid is refused before registration and kept after it', async () => {
    await setup();
    await expect(add({ gstCents: 1000 })).rejects.toThrow(/GST paid is 0/);
    await expect(add({ gstCents: 1000 }, { gstRegisteredFrom: '2026-11-02' })).rejects.toThrow(/GST paid is 0/);
    await add({ gstCents: 1000 }, { gstRegisteredFrom: '2026-11-01' });
    expect((await entries())[0]!.gstCents).toBe(-1000);
  });

  it('refuses bad input', async () => {
    await setup();
    for (const over of [
      { date: '2026-11-03' }, { date: '2026-02-30' }, { date: '' }, { supplier: ' ' }, { supplier: 'x'.repeat(101) }, { category: 'Snacks' },
      { amountCents: 0 }, { amountCents: undefined }, { gstCents: Number.NaN }, { gstCents: 11001 }, { method: 'bitcoin' }, { description: 'x'.repeat(201) },
    ]) {
      await expect(add(over, { gstRegisteredFrom: '2026-01-01' }), JSON.stringify(over)).rejects.toThrow(LedgerError);
    }
    expect(await all()).toEqual([]);
  });

  it('an entry is never edited or deleted, only reversed once, with a reason, by its opposite dated today', async () => {
    await setup();
    const id = await add({ date: '2026-06-30' });
    for (const sql of ['UPDATE ledger_entries SET gross_cents = 0', 'DELETE FROM ledger_entries']) await expect(t.db.query(sql)).rejects.toThrow(/never edited or deleted/);
    await expect(reverseEntry(t.db, { id, reason: ' ', by: BY, now: t.clock.now })).rejects.toThrow(/reason/);
    const made = await reverseEntry(t.db, { id, reason: 'Wrong amount', by: BY, now: t.clock.now });
    await expect(reverseEntry(t.db, { id, reason: 'again', by: BY, now: t.clock.now })).rejects.toThrow(/already/);
    await expect(reverseEntry(t.db, { id: made, reason: 'undo', by: BY, now: t.clock.now })).rejects.toThrow(/can’t be reversed/);
    expect(await entries(2025)).toMatchObject([{ id, grossCents: -11000, reversedById: made }]);
    expect(await entries(2026)).toMatchObject([{ id: made, date: '2026-11-02', grossCents: 11000, reversesId: id, reason: 'Wrong amount' }]);
  });

  it('the categories are a setting', () => {
    const base = { APP_ENV: 'staging', DATABASE_URL: 'postgres://x@localhost/x', EMAIL_ALLOWLIST: 'a@example.com', PUBLIC_SITE_ORIGIN: 'http://localhost:4321' };
    expect(loadConfig({ ...base }).LEDGER_EXPENSE_CATEGORIES).toBeUndefined();
    expect(loadConfig({ ...base, LEDGER_EXPENSE_CATEGORIES: ' Grit, Tape ,,Grit' }).LEDGER_EXPENSE_CATEGORIES).toEqual(['Grit', 'Tape']);
  });
});

describe('AC5: financial years and the CSVs', () => {
  it('a year runs 1 July to 30 June, by the Sydney day', async () => {
    expect([financialYearOf('2027-06-30'), financialYearOf('2027-07-01')]).toEqual([2026, 2027]);
    expect(new Date(sydneyMidnight('2027-07-01') * 1000).toISOString()).toBe('2027-06-30T14:00:00.000Z');
    expect(new Date(sydneyMidnight('2027-01-01') * 1000).toISOString()).toBe('2026-12-31T13:00:00.000Z');
    await setup('2027-06-30T13:59:00Z'); // 30 June, 11:59 pm in Sydney
    await paidOrder();
    t.clock.now = new Date('2027-06-30T14:01:00Z'); // 1 July
    await paidOrder('sam@test.picklemypaddle.com');
    await sync();
    expect((await entries(2026)).map((e) => e.date)).toEqual(['2027-06-30', '2027-06-30']);
    expect((await entries(2027)).map((e) => e.date)).toEqual(['2027-07-01', '2027-07-01']);
  });

  it('the ledger and summary files, exactly; typed text can’t become a spreadsheet formula', async () => {
    await setup();
    await add({ supplier: '=HYPERLINK("x")', description: 'Tape, 2 rolls "wide"', amountCents: 1250, receiptLocation: '' , receiptKept: false });
    await add({ category: 'Packaging', supplier: 'Box Co', description: '', amountCents: 500, method: 'cash' });
    const [a, b] = await entries();
    expect(ledgerCsv(await entries())).toBe(
      'entry,date,type,category,description,reference,method,total,gst,net,source,supplier,receipt_kept,receipt_location,entered_by,reverses_entry,reason\r\n' +
        `${a!.id},2026-11-01,expense,"Materials (grit, tape)","Tape, 2 rolls ""wide""",,Card,-12.50,0.00,-12.50,manual,"'=HYPERLINK(""x"")",no,,${BY},,\r\n` +
        `${b!.id},2026-11-01,expense,Packaging,Packaging: Box Co,,Cash,-5.00,0.00,-5.00,manual,Box Co,yes,Blue folder,${BY},,\r\n`,
    );
    expect(summaryCsv(2026, await entries(), NOT_REGISTERED)).toBe(
      'financial_year,type,category,entries,total,gst,net\r\n' +
        '2026-27,expense,"Materials (grit, tape)",1,-12.50,0.00,-12.50\r\n' +
        '2026-27,expense,Packaging,1,-5.00,0.00,-5.00\r\n' +
        '2026-27,expense,All,2,-17.50,0.00,-17.50\r\n' +
        '2026-27,total,All,2,-17.50,0.00,-17.50\r\n',
    );
  });

  it('once registered, the summary adds GST collected and GST paid', async () => {
    await setup();
    const tax = { gstRegisteredFrom: '2026-11-01' };
    await add({ gstCents: 1000 }, tax);
    const b = await invoicedBatch(2, '2026-11-01');
    await recordClubPayment(t.db, { batchReference: b.reference, amountCents: 11880, method: 'payid', paidOn: '2026-11-02', reference: null, by: BY, now: t.clock.now });
    await sync(tax);
    const csv = summaryCsv(2026, await entries(), tax);
    expect(csv).toContain('2026-27,gst_collected,All,,,10.80,\r\n');
    expect(csv).toContain('2026-27,gst_paid,All,,,10.00,\r\n');
    expect(summaryCsv(2025, [], tax)).not.toContain('gst_');
  });
});

describe('AC6: no personal data; erasure and retention leave the ledger as it was', () => {
  it('byte-identical after erasing the customer and after retention deletes the order', async () => {
    await setup();
    const { reference } = await paidOrder();
    for (const to of ['in_queue', 'regritted', 'posted_back', 'completed'] as const) {
      await transitionOrder(deps(), { reference, to, actor: 'admin', ...(to === 'in_queue' ? { arrivedOn: '2026-11-02' } : {}), ...(to === 'posted_back' ? { trackingNumber: 'AP999' } : {}) });
    }
    await sync();
    const before = JSON.stringify(await all());
    expect(before).not.toMatch(/pat\.payer|Pat\b|Example St/i);
    const plan = await planErasure({ db: t.db }, EMAIL, t.clock.now);
    await eraseCustomer({ db: t.db, photos: t.photos, crm: null }, EMAIL, plan.fingerprint, t.clock.now);
    await sync();
    expect(JSON.stringify(await all())).toBe(before);
    expect((await runRetention({ db: t.db, photos: t.photos, crm: null }, new Date('2032-01-01T00:00:00Z'))).paid).toBe(1);
    expect((await t.db.query('SELECT 1 FROM payments')).rows).toEqual([]);
    await sync();
    expect(JSON.stringify(await all())).toBe(before);
  });
});

describe('AC4 and AC7: the check against Stripe', () => {
  it('nothing missing after payments and refunds; payouts listed apart and never income', async () => {
    await setup();
    const { pi } = await paidOrder();
    stripe.refund(pi, 1000);
    await pollEvents(t.payments!);
    stripe.payout(5000);
    await sync();
    const check = await checkAgainstStripe(t.db, t.payments!.stripe, 2026);
    expect(check).toMatchObject({ checked: 3, missing: [], payouts: [{ amountCents: 5000, date: '2026-11-02', type: 'payout' }] });
    expect((await entries()).map((e) => e.grossCents)).not.toContain(5000);
    // Only charges and refunds are expanded: the key can't read payouts.
    expect(stripe.calls.filter((c) => c.path.includes('expand%5B%5D=data.source')).every((c) => /type=(charge|refund)/.test(c.path))).toBe(true);
  });

  it('lists a payment, a fee, a refund and anything else that has no entry, and a reversed one', async () => {
    await setup();
    const { pi } = await paidOrder();
    stripe.refund(pi, 1000);
    stripe.otherBalance('adjustment', -7170);
    const check = () => checkAgainstStripe(t.db, t.payments!.stripe, 2026);
    expect((await check()).missing.map((m) => [m.type, m.amountCents])).toEqual([
      ['charge', 7170], ['charge', -fee(7170)], ['refund', -1000], ['adjustment', -7170],
    ]);
    await pollEvents(t.payments!);
    await sync();
    expect((await check()).missing.map((m) => m.type)).toEqual(['adjustment']);
    const income = (await entries()).find((e) => e.kind === 'income')!;
    await reverseEntry(t.db, { id: income.id, reason: 'test', by: BY, now: t.clock.now });
    expect((await check()).missing.map((m) => m.what)).toContain('payment with no matching income entry');
  });

  it('reads every page of a long year', async () => {
    await setup();
    for (let i = 0; i < 205; i++) stripe.otherBalance('stripe_fee', -1);
    expect((await checkAgainstStripe(t.db, t.payments!.stripe, 2026)).checked).toBe(205);
  });
});

describe('refunds and fees that arrive late', () => {
  it('a refund made before the payment was applied still reaches the ledger, once', async () => {
    await setup();
    const { statusToken, reference } = (await (await post(t, await orderForm(t))).json()) as { reference: string; statusToken: string };
    await transitionOrder(deps(), { reference, to: 'accepted', actor: 'admin' });
    await api('orders/pay', { token: statusToken });
    stripe.pay([...stripe.sessions.keys()].at(-1)!);
    const pi = stripe.intentOf([...stripe.sessions.keys()].at(-1)!);
    stripe.refund(pi, 1000);
    await pollEvents(t.payments!);
    await sync();
    await sync();
    expect(brief(await entries())).toEqual([['income', 'Direct orders', 7170, 0], ['fee', 'Payment fees', -fee(7170), 0], ['refund', 'Direct orders', -1000, 0]]);
    stripe.refund(pi, 500);
    await pollEvents(t.payments!);
    await sync();
    expect((await entries()).filter((e) => e.kind === 'refund').map((e) => e.grossCents)).toEqual([-1000, -500]);
  });

  it('a refund is dated the day Stripe made it, not the day the service heard: the year stays right', async () => {
    await setup('2027-06-30T01:00:00Z');
    const direct = await paidOrder();
    const b = await invoicedBatch(2);
    t.clock.now = new Date('2027-06-30T13:00:00Z'); // 11 pm on 30 June in Sydney
    stripe.refund(direct.pi, 1000);
    t.clock.now = new Date('2027-07-01T01:00:00Z'); // heard the next day
    await pollEvents(t.payments!);
    await sync();
    expect((await entries(2026)).filter((e) => e.kind === 'refund')).toMatchObject([{ date: '2027-06-30', grossCents: -1000 }]);
    expect((await entries(2027)).filter((e) => e.kind === 'refund')).toEqual([]);
    expect(b.reference).toBeTruthy();
  });

  it('the check for one year doesn’t count another year’s refunds', async () => {
    await setup('2027-06-10T01:00:00Z');
    const { pi } = await paidOrder();
    stripe.refund(pi, 1000);
    await pollEvents(t.payments!);
    t.clock.now = new Date('2027-07-05T01:00:00Z');
    stripe.refund(pi, 1000); // never heard of
    await sync();
    const check = await checkAgainstStripe(t.db, t.payments!.stripe, 2027);
    expect(check.missing.map((m) => m.amountCents)).toEqual([-1000]);
  });

  it('says when the matching entry is in another year', async () => {
    await setup('2027-06-10T01:00:00Z');
    await paidOrder();
    await sync();
    await t.db.query('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
    await t.db.query("UPDATE ledger_entries SET entry_date = '2027-07-01' WHERE kind = 'income'");
    const check = await checkAgainstStripe(t.db, t.payments!.stripe, 2026);
    expect(check.missing.map((m) => m.what)).toEqual(['payment with no matching income entry in this year (there is one dated in another year)']);
  });

  it('keeps asking for a fee after a week, and the page says while one is missing', async () => {
    await setup();
    stripe.feePending = true;
    await paidOrder();
    const admin = await makeAdmin(t);
    expect(await (await admin.get('/admin/ledger?fy=2026')).text()).toContain('1 card payment in 2026-27 has no Stripe fee yet');
    t.clock.now = new Date('2026-11-20T01:00:00Z');
    stripe.feePending = false;
    await pollEvents(t.payments!);
    await sync();
    expect((await entries()).map((e) => e.kind)).toEqual(['income', 'fee']);
    expect(await (await admin.get('/admin/ledger?fy=2026')).text()).not.toContain('no Stripe fee yet');
  });
});

describe('Stripe’s own charges and the GST on fees', () => {
  it('a charge of Stripe’s own is cleared from the check by an expense with its id', async () => {
    await setup();
    stripe.otherBalance('stripe_fee', -150);
    const check = () => checkAgainstStripe(t.db, t.payments!.stripe, 2026);
    const [line] = (await check()).missing;
    await expect(add({ stripeId: 'pi_123' })).rejects.toThrow(/starts with txn_/);
    await add({ category: 'Payment fees', amountCents: 150, date: '2026-11-02', stripeId: line!.id });
    expect((await check()).missing).toEqual([]);
  });

  it('after registration, a fee’s GST is the tax part Stripe reports', async () => {
    await setup();
    stripe.feeTax = 11;
    await paidOrder();
    await sync({ gstRegisteredFrom: '2026-01-01' });
    expect((await entries()).find((e) => e.kind === 'fee')!.gstCents).toBe(-11);
  });
});

describe('the admin ledger', () => {
  const form = { date: '2026-11-01', supplier: 'Grit Supplies', category: 'Packaging', amount: 'A$24.50', gst: '0', method: 'bank', receiptKept: 'yes' };

  it('adds an expense, reverses it, and downloads the files', async () => {
    await setup();
    const admin = await makeAdmin(t, { stripe: t.payments!.stripe });
    await paidOrder();
    let r = await admin.post('/admin/ledger/expenses', form);
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/admin/ledger?fy=2026&done=expense');
    let page = await (await admin.get('/admin/ledger?fy=2026')).text(); // brought up to date on view
    expect(page).toContain('Grit Supplies');
    expect(page).toContain('Card payment, order PMP-');
    expect(page).toContain('href="/admin/ledger"');
    const id = (await entries()).find((e) => e.kind === 'expense')!.id;
    expect(await (await admin.get(`/admin/ledger/entries/${id}`)).text()).toContain('Don’t put a customer’s name or details in the reason');
    r = await admin.post(`/admin/ledger/entries/${id}/reverse`, { reason: 'Entered twice' });
    expect(r.status).toBe(303);
    r = await admin.get('/admin/ledger/ledger-FY2026-27.csv');
    expect(r.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(r.headers.get('content-disposition')).toBe('attachment; filename="ledger-FY2026-27.csv"');
    expect(await r.text()).toContain('Entered twice');
    expect(await (await admin.get('/admin/ledger/summary-FY2026-27.csv')).text()).toContain('2026-27,total,All,');
    expect((await admin.get('/admin/ledger/ledger-FY2026-28.csv')).status).toBe(404);
    expect((await admin.get('/admin/ledger/entries/999')).status).toBe(404);
  });

  it('keeps what was typed when an expense is refused, and escapes it', async () => {
    await setup();
    const admin = await makeAdmin(t);
    const r = await admin.post('/admin/ledger/expenses', { ...form, supplier: '<b>Grit</b>', amount: 'lots' });
    expect(r.status).toBe(400);
    const page = await r.text();
    expect(page).toContain('Enter the amount paid');
    expect(page).toContain('value="&lt;b&gt;Grit&lt;/b&gt;"');
    expect(page).toContain('Payments aren’t set up here');
    expect((await admin.post('/admin/ledger/expenses', { ...form, _csrf: 'nope' })).status).toBe(403);
  });

  it('checks against Stripe on request and says so when Stripe can’t be reached', async () => {
    await setup();
    const admin = await makeAdmin(t, { stripe: t.payments!.stripe });
    await paidOrder();
    stripe.payout(5000);
    let page = await (await admin.get('/admin/ledger?fy=2026&check=stripe')).text();
    expect(page).toContain('are accounted for');
    expect(page).toContain('payouts-FY2026-27.csv');
    expect(await (await admin.get('/admin/ledger/payouts-FY2026-27.csv')).text()).toMatch(/^date,amount,stripe_id,type\r\n2026-11-02,50\.00,txn_/);
    stripe.failNext.push(500);
    page = await (await admin.get('/admin/ledger?fy=2026&check=stripe')).text();
    // Next to the button the browser jumps to, with what Stripe said.
    expect(page.slice(page.indexOf('id="stripe"'))).toMatch(/role="alert"[^>]*>Stripe couldn’t be checked \(http:500:api_error\)/);
  });

  it('the service’s jobs write the entries without anyone opening the page', async () => {
    await setup();
    await paidOrder();
    const stop = startJobs(t.db, t.photos, null, null, () => t.clock.now, false, null);
    await expect.poll(async () => (await all()).length).toBe(2);
    stop();
  });
});
