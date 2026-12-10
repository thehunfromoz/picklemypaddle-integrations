/**
 * SCRUM-116 follow-up, from Attila's UAT (10 Dec 2026; Jira comment 10284).
 *  AC1 a later adjustment note lists the earlier notes on the same invoice (number, date, amount, link) and
 *      "Total credited on this invoice", in its frozen snapshot; a first note doesn't; both note pages show it.
 *  AC2 its email shows this note's credit, each earlier note, the total credited and what is owing.
 *  AC3 batch rows show invoiced, written off, charged, paid (less money paid back) and owing, and a
 *      disputed invoice links to its Disputed invoices entry.
 *  AC4 an invoice written off in full with nothing paid reads "Settled", not "Paid": admin, the Orders
 *      page and the club's page.
 *  AC5 money owing only because of a refund: the batch page asks "write off the refunded A$x" (the form
 *      pre-filled) or "the club owes this again" (stored, so it stops asking); the refund alert says so.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createBatch, createClub, findBatch, invoiceBatch } from '../src/clubs/clubs.js';
import { clubPageForToken } from '../src/clubs/link.js';
import { invoiceBalance, markRefundsOwedAgain, recordClubPayment, recordClubRefund, refundQuestionCents, refundsOfInvoice } from '../src/clubs/payments.js';
import { writeOffInvoiceLines, writeOffSuggestion } from '../src/clubs/write-offs.js';
import { DEFAULT_SELLER, documentByNumber, type Seller } from '../src/documents/documents.js';
import { processOutbox } from '../src/email/outbox.js';
import type { EmailMessage } from '../src/email/sender.js';
import { render } from '../src/email/templates.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => t?.close());

const BILLING = 'jo@test.picklemypaddle.com';
const plain: Seller = { ...DEFAULT_SELLER, payId: 'payments@picklemypaddle.com' };
const registered: Seller = { ...plain, gstRegisteredFrom: '2026-11-01' };

async function sendAll(): Promise<EmailMessage[]> {
  const sent: EmailMessage[] = [];
  await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: [BILLING], siteUrl: SITE, adminUrl: 'https://admin.test' }, now: () => t.clock.now });
  return sent;
}
const api = (path: string, body: unknown) =>
  t.app.request(`/api/clubs/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: SITE } });
const tokenFor = (m: EmailMessage, number: string) => new RegExp(`/club/invoice\\?n=${number}#([A-Za-z0-9_-]{43})`).exec(m.text)![1]!;

async function invoiced(opts: { paddles?: number; seller?: Seller; fresh?: boolean } = {}) {
  if (opts.fresh !== false) {
    t = await makeApp();
    t.clock.now = new Date('2026-11-04T01:00:00Z');
  }
  const club = await createClub(t.db, { name: `Inner West PC ${Math.random().toString(36).slice(2, 6)}`, billingName: 'Jo Treasurer', billingEmail: BILLING, billingAddress: '1 Court St', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  const batch = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-11-02', paddleCount: opts.paddles ?? 2, notes: null, now: t.clock.now });
  await invoiceBatch({ db: t.db, seller: opts.seller ?? plain, isProduction: false, now: t.clock.now }, { reference: batch.reference, unchangedCount: 0 });
  const b = (await findBatch(t.db, batch.reference))!;
  const sent = await sendAll();
  const linkMail = sent.find((m) => /\/club#/.test(m.text));
  return { clubId: club.id, batch: b, invoiceId: b.invoice!.id, number: b.invoice!.number, linkToken: linkMail ? /\/club#([A-Za-z0-9_-]{43})/.exec(linkMail.text)![1]! : null };
}

const writeOff = (reference: string, cents: number, seller: Seller = plain) =>
  writeOffInvoiceLines(t.db, { batchReference: reference, amounts: new Map([[0, cents]]), reason: 'Agreed with the club', by: 'attila@test', now: t.clock.now, seller });
const pay = (reference: string, cents: number) =>
  recordClubPayment(t.db, { batchReference: reference, method: 'payid', amountCents: cents, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
const payBack = (reference: string, cents: number) =>
  recordClubRefund(t.db, { batchReference: reference, method: 'payid', amountCents: cents, refundedOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });

describe('AC1 and AC2: a later note lists the earlier ones (UAT: A$20 then A$34 on A$108)', () => {
  it('freezes the earlier notes and the total credited into the second note, shows them, and the email no longer reads as the invoice total', async () => {
    const { batch, number } = await invoiced({ paddles: 2 }); // A$108
    const first = await writeOff(batch.reference, 2000);
    const firstMail = (await sendAll()).find((m) => m.subject.includes(first.noteNumber))!;
    const second = await writeOff(batch.reference, 3400);

    const n1 = (await documentByNumber(t.db, first.noteNumber))!.snapshot;
    const n2 = (await documentByNumber(t.db, second.noteNumber))!.snapshot;
    expect(n1.earlierNotes).toBeUndefined();
    expect(n1.totalCreditedCents).toBeUndefined();
    expect(n2).toMatchObject({ totalCents: 3400, earlierNotes: [{ number: first.noteNumber, issuedOn: '2026-11-04', totalCents: 2000 }], totalCreditedCents: 5400 });

    // The admin's note page: the earlier note with its link, and the total credited.
    const admin = await makeAdmin(t);
    const page = await (await admin.get(`/admin/documents/${second.noteNumber}`)).text();
    expect(page).toContain('Earlier credit notes on this invoice');
    expect(page).toContain(`<a href="/admin/documents/${first.noteNumber}">${first.noteNumber}</a> of 4 November 2026: A$20.00`);
    expect(page).toContain('Total credited on this invoice: A$54.00');
    expect(await (await admin.get(`/admin/documents/${first.noteNumber}`)).text()).not.toContain('data-testid="earlier-notes"');

    // AC2: the second note's email.
    const mail = (await sendAll()).find((m) => m.subject.includes(second.noteNumber))!;
    expect(mail.text).toContain('Credit on this note: A$34');
    expect(mail.text).toContain(`Earlier credit note ${first.noteNumber}: A$20`);
    expect(mail.text).toContain('Total credited on this invoice: A$54');
    expect(mail.text).toContain('Now owing on the invoice: A$54');
    // The first note's email is as before: no earlier notes, "Total credit".
    expect(firstMail.text).toContain('Total credit: A$20');
    expect(firstMail.text).not.toContain('Total credited on this invoice');

    // The second note's emailed link opens the earlier note on the same invoice, but not the invoice itself.
    const token = tokenFor(mail, second.noteNumber);
    const earlier = await api('invoice', { token, number: first.noteNumber });
    expect(earlier.status).toBe(200);
    expect(((await earlier.json()) as { snapshot: { number: string } }).snapshot.number).toBe(first.noteNumber);
    expect((await api('invoice', { token, number })).status).toBe(404);
  });

  it('a note’s link never opens a note on another invoice', async () => {
    const a = await invoiced({ paddles: 2 });
    const noteA = await writeOff(a.batch.reference, 1000);
    await sendAll();
    const b = await invoiced({ paddles: 2, fresh: false });
    await writeOff(b.batch.reference, 1000);
    const noteB2 = await writeOff(b.batch.reference, 500);
    const mail = (await sendAll()).find((m) => m.subject.includes(noteB2.noteNumber))!;
    expect((await api('invoice', { token: tokenFor(mail, noteB2.noteNumber), number: noteA.noteNumber })).status).toBe(404);
  });

  it('once GST-registered: the earlier adjustment notes and the total include GST', async () => {
    const { batch } = await invoiced({ paddles: 1, seller: registered }); // 5400 + 540
    const first = await writeOff(batch.reference, 1000, registered); // 1000 + 100
    const second = await writeOff(batch.reference, 1000, registered); // 1000 + 100
    expect((await documentByNumber(t.db, second.noteNumber))!.snapshot).toMatchObject({ heading: 'Adjustment note', earlierNotes: [{ number: first.noteNumber, totalCents: 1100 }], totalCreditedCents: 2200 });
    const mail = (await sendAll()).find((m) => m.subject.includes(second.noteNumber))!;
    expect(mail.text).toContain(`Earlier adjustment note ${first.noteNumber}: A$11`);
    expect(mail.text).toContain('Total credited on this invoice: A$22');
  });
});

describe('AC3: batch rows show what was charged and paid', () => {
  it('after write-offs and a payment: invoiced, written off, charged, paid and owing, and a Disputed link', async () => {
    const { clubId, batch, number, invoiceId } = await invoiced({ paddles: 2 });
    await writeOff(batch.reference, 2000);
    await writeOff(batch.reference, 3400);
    await pay(batch.reference, 5400);
    expect((await findBatch(t.db, batch.reference))!.invoice).toMatchObject({ totalCents: 10800, writtenOffCents: 5400, chargedCents: 5400, paidCents: 5400, balanceCents: 0, settledByNote: false });
    await payBack(batch.reference, 3000);
    expect((await findBatch(t.db, batch.reference))!.invoice).toMatchObject({ paidCents: 2400, balanceCents: 3000 });
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 3000 });

    const admin = await makeAdmin(t);
    const club = await (await admin.get(`/admin/clubs/${clubId}`)).text();
    const row = club.split('<tr>').find((x) => x.includes(batch.reference) && x.includes('class="num"'))!;
    expect(row).toMatch(/A\$108<\/td><td class="num">A\$54<\/td><td class="num">A\$54<\/td><td class="num">A\$24<\/td><td class="num">A\$30<\/td>/);
    // SCRUM-125: the link asks for the invoice, so the club page shows the page of the table it is on, opened.
    expect(row).toContain(`href="/admin/clubs/${clubId}?inv=${number}#disputed-${number}">Disputed</a>`);
    expect(club).toContain(`id="disputed-${number}"`);
    // Open batches (every club): the same link to the club's page.
    const open = await (await admin.get('/admin/batches')).text();
    expect(open).toContain(`href="/admin/clubs/${clubId}?inv=${number}#disputed-${number}">Disputed</a>`);
  });

  it('a batch with no write-off has no Disputed link', async () => {
    const { clubId, batch } = await invoiced({ paddles: 2 });
    await pay(batch.reference, 10800);
    const admin = await makeAdmin(t);
    const club = await (await admin.get(`/admin/clubs/${clubId}`)).text();
    expect(club).not.toContain('>Disputed</a>');
    expect(club).toContain('Paid: to return');
  });
});

describe('AC4: written off in full with nothing paid reads "Settled"', () => {
  it('admin, the Orders page and the club’s own page say Settled', async () => {
    const { clubId, batch, linkToken } = await invoiced({ paddles: 2 });
    await writeOff(batch.reference, 10800);
    const b = (await findBatch(t.db, batch.reference))!;
    expect(b).toMatchObject({ status: 'paid', invoice: { settledByNote: true } });
    const admin = await makeAdmin(t);
    expect(await (await admin.get(`/admin/clubs/${clubId}`)).text()).toContain('Settled: to return');
    expect(await (await admin.get(`/admin/batches/${batch.reference}`)).text()).toContain('Settled: to return');
    expect(await (await admin.get('/admin/orders?status=all')).text()).toContain('<span class="badge">Settled</span>');
    expect(linkToken).not.toBeNull();
    const page = await clubPageForToken(t.db, linkToken, { isProduction: false, canPayByCard: false });
    expect(page).toMatchObject({ batches: [{ reference: batch.reference, statusLabel: 'Settled: on its way back soon' }] });
  });

  it('paid by the club, then written off in full: still Paid (money was kept until refunded)', async () => {
    const { batch } = await invoiced({ paddles: 2 });
    await pay(batch.reference, 10800);
    await writeOff(batch.reference, 10800);
    expect((await findBatch(t.db, batch.reference))!.invoice).toMatchObject({ settledByNote: false, balanceCents: -10800 });
  });
});

describe('AC5: money owing only because of a refund', () => {
  const refundIds = async (invoiceId: string) => (await refundsOfInvoice(t.db, invoiceId)).filter((r) => !r.decision).map((r) => r.id).join(',');

  it('asks; "Write off the refunded A$30" pre-fills the form, and writing it off brings the balance to zero', async () => {
    const { batch, invoiceId } = await invoiced({ paddles: 2 });
    await pay(batch.reference, 10800);
    const admin = await makeAdmin(t);
    expect(await (await admin.get(`/admin/batches/${batch.reference}`)).text()).not.toContain('data-testid="refund-question"');
    await payBack(batch.reference, 3000);
    const ids = await refundIds(invoiceId);
    let page = await (await admin.get(`/admin/batches/${batch.reference}`)).text();
    expect(page).toContain('data-testid="refund-question"');
    expect(page).toContain('A$30 is owing because money was paid back to the club.');
    expect(page).toContain('Write off the refunded A$30');
    expect(page).toContain(`name="refunds" value="${ids}"`);
    expect(page).not.toMatch(/<details class="action" open><summary>Write off part/);

    page = await (await admin.get(`/admin/batches/${batch.reference}?writeOff=refund&refunds=${ids}`)).text();
    expect(page).toMatch(/<details class="action" open><summary>Write off part of the invoice/);
    expect(page).toContain('value="30.00" data-testid="write-off-line"');
    expect(page).toContain(`name="forRefunds" value="${ids}"`);

    const r = await admin.post(`/admin/batches/${batch.reference}/write-off`, { line0: '30.00', reason: 'Goodwill for the wait', forRefunds: ids });
    expect(r.headers.get('location')).toContain('done=written_off');
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 0 });
    expect((await refundsOfInvoice(t.db, invoiceId)).map((x) => x.decision)).toEqual(['written_off']);
    expect(await (await admin.get(`/admin/batches/${batch.reference}`)).text()).not.toContain('data-testid="refund-question"');
  });

  it('review of #57: a write-off for the refund that leaves money owing still stops the question (no second write-off offered)', async () => {
    const { batch, invoiceId } = await invoiced({ paddles: 2 });
    await pay(batch.reference, 10800);
    await payBack(batch.reference, 3000);
    const admin = await makeAdmin(t);
    // Attila changes the pre-filled A$30 to A$10: A$20 stays owing, as an ordinary balance.
    await admin.post(`/admin/batches/${batch.reference}/write-off`, { line0: '10', reason: 'Part goodwill', forRefunds: await refundIds(invoiceId) });
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 2000 });
    const page = await (await admin.get(`/admin/batches/${batch.reference}`)).text();
    expect(page).not.toContain('data-testid="refund-question"');
    expect(page).toContain('Owing after a refund: <strong>A$20</strong>');
  });

  it('review of #57: an old page’s answer never covers a refund that came in after it was loaded', async () => {
    const { batch, invoiceId } = await invoiced({ paddles: 2 });
    await pay(batch.reference, 10800);
    await payBack(batch.reference, 3000);
    const shown = await refundIds(invoiceId);
    await payBack(batch.reference, 1000); // e.g. a card refund from Stripe, while the page was open
    const admin = await makeAdmin(t);
    const r = await admin.post(`/admin/batches/${batch.reference}/refunds/owed-again`, { refunds: shown });
    expect(r.status).toBe(400);
    expect(await r.text()).toContain('have changed since the page was loaded');
    const w = await admin.post(`/admin/batches/${batch.reference}/write-off`, { line0: '30', reason: 'Goodwill', forRefunds: shown });
    expect(w.status).toBe(400);
    expect((await refundsOfInvoice(t.db, invoiceId)).map((x) => x.decision)).toEqual([null, null]);
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 4000 }); // the write-off was refused as a whole
    // Nor does an old "write off the refund" link fill the form in.
    expect(await (await admin.get(`/admin/batches/${batch.reference}?writeOff=refund&refunds=${shown}`)).text()).not.toContain('name="forRefunds"');
    expect(await (await admin.get(`/admin/batches/${batch.reference}`)).text()).toContain('A$40 is owing because money was paid back to the club.');
  });

  it('"The club owes this again" stores the answer and stops asking; a later refund asks again', async () => {
    const { batch, invoiceId } = await invoiced({ paddles: 2 });
    await pay(batch.reference, 10800);
    await payBack(batch.reference, 3000);
    const admin = await makeAdmin(t);
    const r = await admin.post(`/admin/batches/${batch.reference}/refunds/owed-again`, { refunds: await refundIds(invoiceId) });
    expect(r.headers.get('location')).toContain('done=owed_again');
    expect((await refundsOfInvoice(t.db, invoiceId)).map((x) => x.decision)).toEqual(['owed_again']);
    const page = await (await admin.get(`/admin/batches/${batch.reference}`)).text();
    expect(page).not.toContain('data-testid="refund-question"');
    expect(page).toContain('Owing after a refund: <strong>A$30</strong>');
    // Asked twice: nothing left to decide.
    const again = await admin.post(`/admin/batches/${batch.reference}/refunds/owed-again`, { refunds: '1' });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('nothing to decide');
    // The answer is stored per refund, so a later one asks again, for its own amount.
    await payBack(batch.reference, 1000);
    expect(await (await admin.get(`/admin/batches/${batch.reference}`)).text()).toContain('A$10 is owing because money was paid back to the club.');
  });

  it('no question for a refund of an overpayment (balance zero) or with nothing owing', async () => {
    const { batch, invoiceId } = await invoiced({ paddles: 2 });
    await pay(batch.reference, 10800);
    await writeOff(batch.reference, 500);
    await payBack(batch.reference, 500);
    expect(refundQuestionCents(0, await refundsOfInvoice(t.db, invoiceId))).toBe(0);
    await expect(markRefundsOwedAgain(t.db, { batchReference: batch.reference, refundIds: [], by: 'a', now: t.clock.now })).rejects.toMatchObject({ code: 'nothing_to_decide' });
    expect(refundQuestionCents(5000, [{ amountCents: 2000, decision: null }, { amountCents: 9000, decision: 'owed_again' }])).toBe(2000);
    expect(refundQuestionCents(1500, [{ amountCents: 2000, decision: null }])).toBe(1500);
  });

  it('once GST-registered, the suggestion is before GST, like the form', async () => {
    const { batch, invoiceId } = await invoiced({ paddles: 1, seller: registered }); // 5400 + 540
    expect(await writeOffSuggestion(t.db, invoiceId, 1100)).toEqual(new Map([[0, 1000]]));
    expect(await writeOffSuggestion(t.db, invoiceId, 99999)).toEqual(new Map([[0, 5400]]));
    expect(batch.reference).toMatch(/^PMPB-/);
  });

  it('the refund alert says what to do next', () => {
    const email = render('alert_payment', {
      test: true, siteUrl: SITE, reference: 'PMPB-4K7QX', club: { name: 'Inner West PC' }, refund: { amountCents: 3000 } as never,
      problem: 'A$30 was refunded. The invoice now has A$30 owing, and the batch is back to Invoiced.', adminUrl: 'https://admin.test/admin/batches/PMPB-4K7QX',
    } as never);
    expect(email.text).toContain('A refund on its own doesn’t change what the club owes.');
    expect(email.text).toContain('“Write off the refunded amount”');
    expect(email.text).toContain('“The club owes this again”');
  });
});
