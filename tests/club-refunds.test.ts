/**
 * SCRUM-101 (decided 9 Dec 2026): money paid back to a club reopens the invoice's balance.
 *  1. A card refund made in Stripe is recorded once (return, poller, webhook), the balance reopens, a
 *     Paid batch goes back to Invoiced, and Attila's alert says what was done.
 *  2. No credit note for a refund: the invoice is unchanged, but it no longer shows as Paid.
 *  3. Partial refunds: each newly refunded amount on its own.
 *  4. PayID or cash paid back is recorded by hand, with the same effect.
 *  + A Returned batch stays Returned, shows what is owing, and can be paid again.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createBatch, createClub, findBatch, invoiceBatch, listBatches, listClubs, returnBatch } from '../src/clubs/clubs.js';
import { hasOverdueInvoice } from '../src/clubs/pickups.js';
import { invoiceBalance, recordClubPayment, recordClubRefund, refundsOfInvoice } from '../src/clubs/payments.js';
import { clubPageForToken } from '../src/clubs/link.js';
import { listBatchesForOrders } from '../src/admin/data.js';
import { batchUnder } from '../src/admin/order-list.js';
import { DEFAULT_SELLER, documentByNumber, shownNotes } from '../src/documents/documents.js';
import { processOutbox } from '../src/email/outbox.js';
import type { EmailMessage } from '../src/email/sender.js';
import { pollEvents } from '../src/payments/payments.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';
import { fakeStripe, type FakeStripe } from './helpers/fake-stripe.js';

let t: TestApp;
let stripe: FakeStripe;
afterEach(async () => t?.close());

const BILLING = 'jo@test.picklemypaddle.com';
const ALERTS = 'sales@picklemypaddle.com';
const seller = { ...DEFAULT_SELLER, payId: 'payments@picklemypaddle.com' };

async function sendAll(allow: string[]): Promise<EmailMessage[]> {
  const sent: EmailMessage[] = [];
  await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: allow, siteUrl: SITE, adminUrl: 'https://admin.test' }, now: () => t.clock.now });
  return sent;
}

const api = (path: string, body: unknown) =>
  t.app.request(`/api/clubs/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: SITE } });

/** A club with an invoiced batch of `paddles` (× A$54), and the club link and invoice tokens from the emails. */
async function invoiced(paddles = 2) {
  stripe = fakeStripe({ clock: { get now() { return t.clock.now; } } });
  t = await makeApp({ stripe });
  t.clock.now = new Date('2026-11-04T01:00:00Z');
  const club = await createClub(t.db, { name: 'Inner West PC', billingName: 'Jo Treasurer', billingEmail: BILLING, billingAddress: '1 Court St', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  const batch = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-11-02', paddleCount: paddles, notes: null, now: t.clock.now });
  await invoiceBatch({ db: t.db, seller, isProduction: false, now: t.clock.now, payByCard: true }, { reference: batch.reference, unchangedCount: 0 });
  const b = (await findBatch(t.db, batch.reference))!;
  const sent = await sendAll([BILLING]);
  const number = b.invoice!.number;
  const invoiceToken = new RegExp(`/club/invoice\\?n=${number}#([A-Za-z0-9_-]{43})`).exec(sent.find((m) => m.subject.includes(number))!.text)![1]!;
  const linkToken = /\/club#([A-Za-z0-9_-]{43})/.exec(sent.find((m) => /\/club#/.test(m.text))!.text)![1]!;
  return { clubId: club.id, batch: b, invoiceId: b.invoice!.id, number, invoiceToken, linkToken };
}

/** Pays the invoice by card through Checkout and the return; the payment intent's id. */
async function payByCard(number: string, token: string): Promise<string> {
  await api('pay', { token, number });
  const sessionId = [...stripe.sessions.keys()].at(-1)!;
  stripe.pay(sessionId);
  expect(await (await api('paid', { sessionId })).json()).toEqual({ paid: true, number });
  return (await t.db.query<{ payment_intent_id: string }>('SELECT payment_intent_id FROM payments ORDER BY id DESC LIMIT 1')).rows[0]!.payment_intent_id;
}

const status = async (reference: string) => (await findBatch(t.db, reference))!.status;

describe('decisions 1 to 3: a card refund in Stripe reopens the balance', () => {
  it('a full refund of a Paid batch: recorded once, owing again, back to Invoiced, and no longer shown as Paid anywhere', async () => {
    const { clubId, batch, invoiceId, number, invoiceToken, linkToken } = await invoiced(2); // A$108
    const pi = await payByCard(number, invoiceToken);
    expect(await status(batch.reference)).toBe('paid');
    expect((await documentByNumber(t.db, number))!.paid).toEqual({ on: '2026-11-04', method: 'card' });

    stripe.refund(pi, 10800);
    await pollEvents(t.payments!);
    await pollEvents(t.payments!); // seen again: nothing more
    expect(await refundsOfInvoice(t.db, invoiceId)).toMatchObject([{ method: 'card', amountCents: 10800, refundedOn: '2026-11-04', reference: pi, recordedBy: 'stripe' }]);
    expect(await invoiceBalance(t.db, invoiceId)).toEqual({ totalCents: 10800, settledCents: 0, balanceCents: 10800 });
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'invoiced', invoice: { balanceCents: 10800 } });

    // Decision 2: no credit note, and the invoice itself is unchanged; it just isn't shown as Paid.
    expect(Number((await t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM documents WHERE kind = 'credit_note'`)).rows[0]!.n)).toBe(0);
    const doc = (await documentByNumber(t.db, number))!;
    expect(doc.paid).toBeNull();
    expect(shownNotes(doc)).toContain('Payment is in full for each invoice.');
    expect((await t.db.query<{ paid_on: string }>(`SELECT paid_on::text AS paid_on FROM documents WHERE id = $1`, [invoiceId])).rows[0]!.paid_on).toBe('2026-11-04');

    // The club's invoice page offers to pay again; the club page shows what is owing.
    const view = (await (await api('invoice', { token: invoiceToken, number })).json()) as { balanceCents: number; canPayByCard: boolean; paid: unknown };
    expect(view).toMatchObject({ balanceCents: 10800, canPayByCard: true, paid: null });
    const page = await clubPageForToken(t.db, linkToken, { isProduction: false, canPayByCard: true });
    expect(page).toMatchObject({ batches: [{ reference: batch.reference, status: 'invoiced', invoice: { balanceCents: 10800 } }] });

    // Admin (comment 10263): not Paid on Open batches, the batch page or the club page.
    expect((await listBatches(t.db, { open: true })).map((b) => [b.reference, b.status])).toEqual([[batch.reference, 'invoiced']]);
    expect((await listClubs(t.db)).find((c) => c.id === clubId)!.openBatches).toBe(1);
    const admin = await makeAdmin(t);
    const batchPage = await (await admin.get(`/admin/batches/${batch.reference}`)).text();
    expect(batchPage).toContain('Owing after a refund: <strong>A$108</strong>');
    expect(batchPage).toContain('refunded in Stripe');
    expect(batchPage).not.toContain('Paid in full.');
    expect(batchPage).not.toContain('still counts it as paid');
    for (const path of ['/admin/batches', `/admin/clubs/${clubId}`]) {
      const html = await (await admin.get(path)).text();
      expect(html).toContain(batch.reference);
      expect(html).not.toMatch(/class="badge[^"]*">Paid(: to return)?</); // the status badge (the batch rows also have a Paid column, SCRUM-116 UAT)
    }

    // Attila is told once, with what was done.
    const alerts = (await sendAll([ALERTS])).filter((m) => m.subject.includes('Club refund recorded'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.subject).toContain(batch.reference);
    expect(alerts[0]!.text).toContain('A$108 was refunded (the payment is now refunded in full). The invoice now has A$108 owing, and the batch is back to Invoiced.');
    expect(alerts[0]!.text).toContain(`https://admin.test/admin/batches/${batch.reference}`);

    // Paid again by card: Paid again (the first paid date stays as the document's history).
    await payByCard(number, invoiceToken);
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'paid', invoice: { balanceCents: 0 } });
    expect((await documentByNumber(t.db, number))!.paid).toEqual({ on: '2026-11-04', method: 'card' });
  });

  it('decision 3: partial refunds are each recorded once, and add up', async () => {
    const { batch, invoiceId, number, invoiceToken } = await invoiced(2);
    const pi = await payByCard(number, invoiceToken);
    stripe.refund(pi, 1000);
    await pollEvents(t.payments!);
    stripe.refund(pi, 2500);
    await pollEvents(t.payments!);
    await pollEvents(t.payments!);
    expect((await refundsOfInvoice(t.db, invoiceId)).map((r) => r.amountCents)).toEqual([1000, 2500]);
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 3500 });
    expect(await status(batch.reference)).toBe('invoiced');
    const alerts = (await sendAll([ALERTS])).filter((m) => m.subject.includes('Club refund recorded'));
    expect(alerts.map((m) => /A\$[\d.]+ was refunded/.exec(m.text)![0])).toEqual(['A$10 was refunded', 'A$25 was refunded']);
    expect(alerts[1]!.text).toContain('The invoice now has A$35 owing');
  });

  it('a refund that fails and is made again is counted once; a lower refunded total is only reported (review of #53)', async () => {
    const { batch, invoiceId, number, invoiceToken } = await invoiced(2);
    const pi = await payByCard(number, invoiceToken);
    stripe.refund(pi, 5000);
    await pollEvents(t.payments!);
    stripe.refund(pi, -5000); // the refund failed: Stripe's refunded total goes back to 0
    await pollEvents(t.payments!);
    expect((await refundsOfInvoice(t.db, invoiceId)).map((r) => r.amountCents)).toEqual([5000]);
    stripe.refund(pi, 5000); // made again
    await pollEvents(t.payments!);
    expect((await refundsOfInvoice(t.db, invoiceId)).map((r) => r.amountCents)).toEqual([5000]);
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 5000 });
    stripe.refund(pi, 1000); // and a further A$10
    await pollEvents(t.payments!);
    expect((await refundsOfInvoice(t.db, invoiceId)).map((r) => r.amountCents)).toEqual([5000, 1000]);
    expect(await status(batch.reference)).toBe('invoiced');
    const alerts = (await sendAll([ALERTS])).filter((m) => m.subject.includes('Club refund'));
    expect(alerts.map((m) => m.subject.replace(/: .*/, ''))).toEqual(['[TEST] Club refund recorded', '[TEST] Club refund to check', '[TEST] Club refund recorded']);
    expect(alerts[1]!.text).toContain('less than the A$50 recorded here');
  });

  it('a charge refunded in Stripe before its payment was applied is counted when it is applied (review of #53)', async () => {
    const { batch, invoiceId, number, invoiceToken } = await invoiced(2);
    await api('pay', { token: invoiceToken, number });
    const sessionId = [...stripe.sessions.keys()].at(-1)!;
    stripe.pay(sessionId);
    const pi = stripe.sessions.get(sessionId)!.payment_intent!;
    stripe.refund(pi, 10800);
    await pollEvents(t.payments!); // sees the payment, then the refund (applied in order)
    expect(await refundsOfInvoice(t.db, invoiceId)).toMatchObject([{ method: 'card', amountCents: 10800 }]);
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'invoiced', invoice: { balanceCents: 10800 } });
  });

  it('a refund of a card payment that was never applied (flagged) leaves the invoice alone', async () => {
    const { batch, invoiceId, number, invoiceToken } = await invoiced(2);
    await api('pay', { token: invoiceToken, number });
    const sessionId = [...stripe.sessions.keys()].at(-1)!;
    await recordClubPayment(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 10800, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    stripe.pay(sessionId);
    await api('paid', { sessionId });
    const pi = (await t.db.query<{ payment_intent_id: string }>('SELECT payment_intent_id FROM payments')).rows[0]!.payment_intent_id;
    stripe.refund(pi, 10800);
    await pollEvents(t.payments!);
    expect(await refundsOfInvoice(t.db, invoiceId)).toEqual([]);
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 0 });
    expect(await status(batch.reference)).toBe('paid');
  });
});

describe('a Returned batch stays Returned when a refund leaves money owing', () => {
  it('shows the amount owing everywhere, stays on the open lists, and takes a payment again', async () => {
    const { clubId, batch, invoiceId, number, invoiceToken } = await invoiced(2);
    const pi = await payByCard(number, invoiceToken);
    await returnBatch({ db: t.db, now: t.clock.now }, { reference: batch.reference, returnedOn: '2026-11-04' });
    expect((await listBatches(t.db, { open: true })).map((b) => b.reference)).toEqual([]);

    stripe.refund(pi, 2000);
    await pollEvents(t.payments!);
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'returned', returnedOn: '2026-11-04', invoice: { balanceCents: 2000 } });
    expect((await listBatches(t.db, { open: true })).map((b) => b.reference)).toEqual([batch.reference]);
    expect((await listClubs(t.db)).find((c) => c.id === clubId)!.openBatches).toBe(1);
    const listed = (await listBatchesForOrders(t.db, 'all', t.clock.now)).find((b) => b.reference === batch.reference)!;
    expect(listed.owing).toBe(true);
    expect(batchUnder(listed)).toBe('accepted'); // counts with the invoiced batches
    expect((await listBatchesForOrders(t.db, 'completed', t.clock.now)).map((b) => b.reference)).toEqual([]);
    const admin = await makeAdmin(t);
    expect(await (await admin.get(`/admin/batches/${batch.reference}`)).text()).toContain('Returned: A$20 owing');
    expect(await (await admin.get('/admin/orders?status=all')).text()).toContain('Owing after a refund');
    expect((await sendAll([ALERTS])).find((m) => m.subject.includes('Club refund recorded'))!.text).toContain('The invoice now has A$20 owing. The batch stays Returned.');

    // The club pays the A$20 again by PayID: settled, still Returned, off the open list.
    const r = await admin.post(`/admin/batches/${batch.reference}/payments`, { amount: '20', paidOn: '2026-11-04', method: 'payid' });
    expect(r.headers.get('location')).toContain('done=payment_paid');
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'returned', invoice: { balanceCents: 0 } });
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 0 });
    expect((await listBatches(t.db, { open: true })).map((b) => b.reference)).toEqual([]);
    // Settled again: a Returned batch takes no more payments.
    await expect(recordClubPayment(t.db, { batchReference: batch.reference, method: 'cash', amountCents: 100, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now }))
      .rejects.toMatchObject({ code: 'not_owing' });
  });
});

describe('after a refund (review of #53)', () => {
  it('a batch paid after it came back (before SCRUM-102: Paid with a return date) becomes Returned and owing, and takes a PayID payment', async () => {
    const { batch, invoiceId } = await invoiced(2);
    await recordClubPayment(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 10800, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    await t.db.query(`UPDATE batches SET returned_on = '2026-11-03' WHERE id = $1`, [batch.id]); // as the old flow left it
    await recordClubRefund(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 2000, refundedOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'returned', returnedOn: '2026-11-03', invoice: { balanceCents: 2000 } });
    expect((await listBatches(t.db, { open: true })).map((b) => b.reference)).toEqual([batch.reference]);
    await recordClubPayment(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 2000, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 0 });
  });

  it('the unpaid-invoice warning on accepting a pickup (agreement 7.5) counts money owing after a refund', async () => {
    const { clubId, batch } = await invoiced(2);
    await recordClubPayment(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 10800, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    await returnBatch({ db: t.db, now: t.clock.now }, { reference: batch.reference, returnedOn: '2026-11-04' });
    expect(await hasOverdueInvoice(t.db, clubId, '2026-11-20')).toBe(false);
    await recordClubRefund(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 2000, refundedOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    expect(await hasOverdueInvoice(t.db, clubId, '2026-11-20')).toBe(true);
    expect(await hasOverdueInvoice(t.db, clubId, '2026-11-05')).toBe(false); // not yet 5 business days after the invoice
  });

  it('paid again after a refund: the invoice tells the latest payment, and the club’s invoice page lists what was paid back', async () => {
    const { batch, number, invoiceToken } = await invoiced(2);
    const pi = await payByCard(number, invoiceToken);
    stripe.refund(pi, 10800);
    await pollEvents(t.payments!);
    const view = (await (await api('invoice', { token: invoiceToken, number })).json()) as { refunds: unknown[] };
    expect(view.refunds).toEqual([{ method: 'card', amountCents: 10800, refundedOn: '2026-11-04' }]);
    t.clock.now = new Date('2026-11-20T01:00:00Z');
    await recordClubPayment(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 10800, paidOn: '2026-11-20', reference: null, by: 'attila@test', now: t.clock.now });
    expect((await documentByNumber(t.db, number))!.paid).toEqual({ on: '2026-11-20', method: 'PayID and card' });
  });
});

describe('decision 4: PayID or cash paid back, recorded by hand', () => {
  const refund = (reference: string, over: Partial<Parameters<typeof recordClubRefund>[1]> = {}) =>
    recordClubRefund(t.db, { batchReference: reference, method: 'payid', amountCents: 10800, refundedOn: '2026-11-04', reference: 'BACK1', by: 'attila@test', now: t.clock.now, ...over });

  it('reopens the balance like a card refund, and the admin page lists it', async () => {
    const { batch, invoiceId, number } = await invoiced(2);
    await recordClubPayment(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 10800, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    const admin = await makeAdmin(t);
    let page = await (await admin.get(`/admin/batches/${batch.reference}`)).text();
    expect(page).toContain('Record PayID or cash paid back to the club');
    expect(page).toContain('Up to A$108');

    const r = await admin.post(`/admin/batches/${batch.reference}/refunds`, { amount: '30', refundedOn: '2026-11-04', method: 'cash', reference: '' });
    expect(r.headers.get('location')).toContain('done=refund_recorded');
    expect(await refundsOfInvoice(t.db, invoiceId)).toMatchObject([{ method: 'cash', amountCents: 3000, reference: null, recordedBy: expect.any(String) }]);
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'invoiced', invoice: { balanceCents: 3000 } });
    expect((await documentByNumber(t.db, number))!.paid).toBeNull();
    page = await (await admin.get(`/admin/batches/${batch.reference}`)).text();
    expect(page).toContain('Paid back to the club');
    expect(page).toContain('Owing after a refund: <strong>A$30</strong>');
    expect(page).toContain('Up to A$78');
  });

  it('refuses card, a bad amount or date, more than was received, and a batch with nothing paid', async () => {
    const { batch, clubId } = await invoiced(2);
    await expect(refund(batch.reference)).rejects.toMatchObject({ code: 'nothing_paid' });
    await recordClubPayment(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 10800, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    await expect(refund(batch.reference, { method: 'card' })).rejects.toMatchObject({ code: 'bad_method' });
    await expect(refund(batch.reference, { amountCents: 0 })).rejects.toMatchObject({ code: 'bad_amount' });
    await expect(refund(batch.reference, { amountCents: 10801 })).rejects.toMatchObject({ code: 'too_much', message: expect.stringContaining('At most A$108') });
    await expect(refund(batch.reference, { refundedOn: '2026-11-05' })).rejects.toMatchObject({ code: 'future_date' });
    await expect(refund(batch.reference, { refundedOn: '2026-11-03' })).rejects.toMatchObject({ code: 'bad_date' }); // before the invoice
    await expect(refund(batch.reference, { refundedOn: '2026-02-30' })).rejects.toMatchObject({ code: 'bad_date' });
    await expect(refund(batch.reference, { reference: 'x'.repeat(101) })).rejects.toMatchObject({ code: 'bad_reference' });
    await refund(batch.reference, { amountCents: 8000 });
    await expect(refund(batch.reference, { amountCents: 2801 })).rejects.toMatchObject({ code: 'too_much', message: expect.stringContaining('At most A$28') });
    const open = await createBatch(t.db, { clubId, collectedOn: '2026-11-03', paddleCount: 2, notes: null, now: t.clock.now });
    await expect(refund(open.reference)).rejects.toMatchObject({ code: 'no_invoice' });
    const admin = await makeAdmin(t);
    const bad = await admin.post(`/admin/batches/${batch.reference}/refunds`, { amount: '500', refundedOn: '2026-11-04', method: 'payid' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('At most A$28');
  });

  it('a refund is never edited or deleted', async () => {
    const { batch } = await invoiced(2);
    await recordClubPayment(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 10800, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    await refund(batch.reference, { amountCents: 100 });
    await expect(t.db.query('UPDATE club_refunds SET amount_cents = 1')).rejects.toThrow(/never edited or deleted/);
    await expect(t.db.query('DELETE FROM club_refunds')).rejects.toThrow(/never edited or deleted/);
  });
});
