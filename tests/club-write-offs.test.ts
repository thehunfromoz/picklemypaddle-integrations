/**
 * SCRUM-116 (decided 8 and 9 Dec 2026): writing off all or part of a club invoice's lines.
 *  AC1 any line with a charge, in part or in full, up to what is left of it; never below zero; a reason always.
 *  AC2 each write-off recorded (date, invoice, batch, line, amounts, reason), never edited or deleted.
 *  AC3 an adjustment note against the issued invoice (PMP-CN, frozen) that reduces the balance; the batch
 *      moves to Paid when nothing is left owing; an overpayment shows as money to refund.
 *  AC4 the club gets the note by email and on its pages, and never the reason.
 *  AC5 the Clubs list marks a club with a disputed invoice (readable by screen readers).
 *  AC6 the club's page lists its disputed invoices; the invoice's admin page shows the same.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createBatch, createClub, findBatch, invoiceBatch, returnBatch } from '../src/clubs/clubs.js';
import { invoiceBalance, recordClubPayment, recordClubRefund } from '../src/clubs/payments.js';
import { clubPageForToken } from '../src/clubs/link.js';
import { disputedClubIds, disputedInvoices, invoiceLineStandings, writeOffInvoiceLines } from '../src/clubs/write-offs.js';
import { DEFAULT_SELLER, documentByNumber, paidLine, shownNotes, type Seller } from '../src/documents/documents.js';
import { processOutbox } from '../src/email/outbox.js';
import type { EmailMessage } from '../src/email/sender.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => t?.close());

const BILLING = 'jo@test.picklemypaddle.com';
const REASON = 'Club disputed the re-grit on two paddles; agreed half off to keep them happy';
const plain: Seller = { ...DEFAULT_SELLER, payId: 'payments@picklemypaddle.com' };
const registered: Seller = { ...plain, gstRegisteredFrom: '2026-11-01' };

async function sendAll(allow: string[]): Promise<EmailMessage[]> {
  const sent: EmailMessage[] = [];
  await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: allow, siteUrl: SITE, adminUrl: 'https://admin.test' }, now: () => t.clock.now });
  return sent;
}
const api = (path: string, body: unknown) =>
  t.app.request(`/api/clubs/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: SITE } });

/** A club with an invoiced batch, the club link token and the invoice's token (from the emails). */
async function invoiced(opts: { paddles?: number; seller?: Seller; method?: 'post'; allowanceCents?: number } = {}) {
  t = await makeApp();
  t.clock.now = new Date('2026-11-04T01:00:00Z');
  const club = await createClub(t.db, { name: 'Inner West PC', billingName: 'Jo Treasurer', billingEmail: BILLING, billingAddress: '1 Court St', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  const batch = await createBatch(t.db, { clubId: club.id, collectedOn: '2026-11-02', paddleCount: opts.paddles ?? 5, notes: null, now: t.clock.now, ...(opts.method ? { method: opts.method } : {}) });
  await invoiceBatch({ db: t.db, seller: opts.seller ?? plain, isProduction: false, now: t.clock.now }, { reference: batch.reference, unchangedCount: 0, ...(opts.allowanceCents ? { postageAllowanceCents: opts.allowanceCents } : {}) });
  const b = (await findBatch(t.db, batch.reference))!;
  const sent = await sendAll([BILLING]);
  const number = b.invoice!.number;
  const invoiceToken = new RegExp(`/club/invoice\\?n=${number}#([A-Za-z0-9_-]{43})`).exec(sent.find((m) => m.subject.includes(number))!.text)![1]!;
  const linkToken = /\/club#([A-Za-z0-9_-]{43})/.exec(sent.find((m) => /\/club#/.test(m.text))!.text)![1]!;
  return { clubId: club.id, batch: b, invoiceId: b.invoice!.id, number, invoiceToken, linkToken, seller: opts.seller ?? plain };
}

const writeOff = (reference: string, amounts: [number, number][], over: Partial<Parameters<typeof writeOffInvoiceLines>[1]> = {}) =>
  writeOffInvoiceLines(t.db, { batchReference: reference, amounts: new Map(amounts), reason: REASON, by: 'attila@test', now: t.clock.now, seller: plain, ...over });

describe('AC1 to AC4: a partial write-off before GST registration', () => {
  it('issues a credit note against the invoice, reduces the balance, emails the club, and never tells the club the reason', async () => {
    const { clubId, batch, invoiceId, number, invoiceToken, linkToken } = await invoiced({ paddles: 5 }); // A$270, one line
    const { noteNumber, balanceCents } = await writeOff(batch.reference, [[0, 5400]]);
    expect(noteNumber).toMatch(/^PMP-CN-\d{4}$/);
    expect(balanceCents).toBe(21600);
    expect(await invoiceBalance(t.db, invoiceId)).toEqual({ totalCents: 27000, settledCents: 5400, balanceCents: 21600 });
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'invoiced', invoice: { balanceCents: 21600 } });
    expect(await invoiceLineStandings(t.db, invoiceId)).toMatchObject([{ index: 0, amountCents: 27000, writtenOffCents: 5400, remainingCents: 21600 }]);

    // The note: frozen, numbered, for the invoice, worded from the line, no reason.
    const note = (await documentByNumber(t.db, noteNumber))!;
    expect(note.snapshot).toMatchObject({
      kind: 'credit_note', heading: 'Credit note', reference: batch.reference, refersTo: { number }, totalCents: 5400, gstCents: 0,
      lines: [{ description: expect.stringMatching(/^Adjustment to: Paddle re-grit/), quantity: 1, amountCents: 5400 }],
    });
    expect(JSON.stringify(note)).not.toContain('disputed');
    expect(note.paid).toBeNull();
    // The invoice itself is untouched and still unpaid.
    expect((await documentByNumber(t.db, number))!.snapshot.totalCents).toBe(27000);
    await expect(t.db.query(`UPDATE documents SET total_cents = 1 WHERE number = $1`, [noteNumber])).rejects.toThrow(/never edited/);

    // AC2: the record, never changed.
    const [d] = await disputedInvoices(t.db, { clubId });
    expect(d).toMatchObject({ invoiceNumber: number, batchReference: batch.reference, originalCents: 27000, writtenOffCents: 5400, chargedCents: 21600,
      writeOffs: [{ lineIndex: 0, lineAmountCents: 27000, amountCents: 5400, reason: REASON, noteNumber, issuedOn: '2026-11-04', recordedBy: 'attila@test' }] });
    await expect(t.db.query('UPDATE club_write_offs SET reason = $1', ['x'])).rejects.toThrow(/never edited or deleted/);
    await expect(t.db.query('DELETE FROM club_write_offs')).rejects.toThrow(/never edited or deleted/);

    // AC4: the email to the billing contact, with the note's private link and what is owing; no reason.
    const sent = await sendAll([BILLING]);
    const m = sent.find((x) => x.subject.includes(noteNumber))!;
    expect(m.to).toBe(BILLING);
    expect(m.subject).toBe(`[TEST] Credit note ${noteNumber} for Inner West PC: invoice ${number} reduced by A$54`);
    expect(m.text).toContain('Now owing on the invoice: A$216');
    for (const part of [m.subject, m.text, m.html]) expect(part).not.toMatch(/disputed|keep them happy/);
    const noteToken = new RegExp(`/club/invoice\\?n=${noteNumber}#([A-Za-z0-9_-]{43})`).exec(m.text)![1]!;
    const noteView = await api('invoice', { token: noteToken, number: noteNumber });
    expect(noteView.status).toBe(200);
    expect(await noteView.text()).not.toMatch(/disputed|keep them happy/);
    // On the club's invoice page and club page: the note's number and amount, the new balance, no reason.
    const invView = await (await api('invoice', { token: invoiceToken, number })).text();
    expect(JSON.parse(invView)).toMatchObject({ balanceCents: 21600, adjustments: [{ number: noteNumber, issuedOn: '2026-11-04', totalCents: 5400 }] });
    expect(invView).not.toMatch(/disputed|keep them happy/);
    const page = await clubPageForToken(t.db, linkToken, { isProduction: false, canPayByCard: false });
    expect(page).toMatchObject({ batches: [{ invoice: { number, balanceCents: 21600, adjustments: [{ number: noteNumber, totalCents: 5400 }] } }] });
    expect(JSON.stringify(page)).not.toMatch(/disputed|keep them happy/);
    // The club's link also opens the note.
    expect((await api('invoice', { token: linkToken, number: noteNumber })).status).toBe(200);
  });

  it('a write-off of everything owing settles the invoice: the batch is Paid and can go back', async () => {
    const { batch, number } = await invoiced({ paddles: 2 });
    await writeOff(batch.reference, [[0, 10800]]);
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'paid', invoice: { balanceCents: 0 } });
    const inv = (await documentByNumber(t.db, number))!;
    expect(paidLine(inv)).toBe('Settled in full by adjustment note on 4 November 2026.');
    expect(shownNotes(inv)).not.toContain('Payment is in full for each invoice.');
    expect((await sendAll([BILLING])).find((m) => m.subject.includes('PMP-CN'))!.text).toContain('Now owing on the invoice: Nothing');
    await returnBatch({ db: t.db, now: t.clock.now }, { reference: batch.reference, returnedOn: '2026-11-04' });
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'returned' });
  });

  it('after the club has paid: the overpayment shows as money to refund, and the email says so', async () => {
    const { batch, invoiceId } = await invoiced({ paddles: 2 });
    await recordClubPayment(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 10800, paidOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    await writeOff(batch.reference, [[0, 2000]]);
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: -2000 });
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'paid' });
    expect((await sendAll([BILLING])).find((m) => m.subject.includes('PMP-CN'))!.text).toContain('Paid over the invoice: A$20, which we’ll refund');
    const admin = await makeAdmin(t);
    expect(await (await admin.get(`/admin/batches/${batch.reference}`)).text()).toContain('Overpaid: A$20 to refund to the club.');
    await recordClubRefund(t.db, { batchReference: batch.reference, method: 'payid', amountCents: 2000, refundedOn: '2026-11-04', reference: null, by: 'attila@test', now: t.clock.now });
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 0 });
    expect(await findBatch(t.db, batch.reference)).toMatchObject({ status: 'paid' });
  });
});

describe('AC1: what can be written off', () => {
  it('refuses no reason, a long reason, a bad amount, more than is left on a line, a line with no charge, and nothing at all', async () => {
    const { batch } = await invoiced({ paddles: 2 });
    await expect(writeOff(batch.reference, [[0, 100]], { reason: '   ' })).rejects.toMatchObject({ code: 'reason_needed' });
    await expect(writeOff(batch.reference, [[0, 100]], { reason: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'bad_reason' });
    await expect(writeOff(batch.reference, [[0, 0]])).rejects.toMatchObject({ code: 'nothing_written_off' });
    await expect(writeOff(batch.reference, [])).rejects.toMatchObject({ code: 'nothing_written_off' });
    await expect(writeOff(batch.reference, [[0, -5]])).rejects.toMatchObject({ code: 'bad_amount', message: expect.stringContaining('at least A$0.01') });
    await expect(writeOff(batch.reference, [[0, 1.5]])).rejects.toMatchObject({ code: 'bad_amount', message: expect.stringContaining('at least A$0.01') });
    await expect(writeOff(batch.reference, [[0, 10801]])).rejects.toMatchObject({ code: 'too_much', message: expect.stringContaining('At most A$108') });
    await expect(writeOff(batch.reference, [[3, 100]])).rejects.toMatchObject({ code: 'bad_line' });
    await writeOff(batch.reference, [[0, 10000]], { reason: 'x'.repeat(500) });
    await expect(writeOff(batch.reference, [[0, 801]])).rejects.toMatchObject({ code: 'too_much', message: expect.stringContaining('At most A$8') });
    expect(Number((await t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM documents WHERE kind = 'credit_note'`)).rows[0]!.n)).toBe(1);
  });

  it('never takes the invoice below zero, even where a postage allowance makes the line worth more than the invoice', async () => {
    const { batch, invoiceId } = await invoiced({ paddles: 6, method: 'post', allowanceCents: 1500 }); // 324 - 15 = A$309
    expect(await invoiceLineStandings(t.db, invoiceId)).toMatchObject([{ index: 0, amountCents: 32400 }]); // the allowance line has no charge to write off
    await expect(writeOff(batch.reference, [[1, 100]])).rejects.toMatchObject({ code: 'bad_line' });
    await expect(writeOff(batch.reference, [[0, 32400]])).rejects.toMatchObject({ code: 'below_zero', message: expect.stringContaining('at most A$309') });
    await writeOff(batch.reference, [[0, 30900]]);
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 0 });
    // The line still has A$15 "left", but the invoice can't go lower: the form is gone.
    const admin = await makeAdmin(t);
    expect(await (await admin.get(`/admin/batches/${batch.reference}`)).text()).not.toContain('Write off part of the invoice');
  });

  it('a batch with no invoice yet can’t be written off', async () => {
    const { clubId } = await invoiced({ paddles: 2 });
    const open = await createBatch(t.db, { clubId, collectedOn: '2026-11-03', paddleCount: 2, notes: null, now: t.clock.now });
    await expect(writeOff(open.reference, [[0, 100]])).rejects.toMatchObject({ code: 'no_invoice' });
  });
});

describe('AC3: GST once registered', () => {
  it('writes off before GST like the invoice, adds GST at 10%, and the last write-off takes exactly the GST left', async () => {
    const { batch, invoiceId, number, seller } = await invoiced({ paddles: 1, seller: registered }); // 5400 + 540 = 5940
    expect((await documentByNumber(t.db, number))!.snapshot).toMatchObject({ treatment: 'gst_exclusive', subtotalCents: 5400, gstCents: 540, totalCents: 5940 });
    const first = await writeOff(batch.reference, [[0, 1005]], { seller }); // GST 100.5 → 101
    const n1 = (await documentByNumber(t.db, first.noteNumber))!.snapshot;
    expect(n1).toMatchObject({ heading: 'Adjustment note', subtotalCents: 1005, gstCents: 101, totalCents: 1106, notes: expect.arrayContaining(['This adjusts a taxable sale.']) });
    const second = await writeOff(batch.reference, [[0, 4395]], { seller }); // the rest: 540 - 101 = 439, not 440
    const n2 = (await documentByNumber(t.db, second.noteNumber))!.snapshot;
    expect(n2).toMatchObject({ subtotalCents: 4395, gstCents: 439, totalCents: 4834 });
    expect(n1.totalCents + n2.totalCents).toBe(5940);
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 0 });
    const email = (await sendAll([BILLING])).find((m) => m.subject.includes(second.noteNumber))!;
    expect(email.subject).toContain('Adjustment note');
    expect(email.text).toContain('GST (10%): A$4.39');
  });
});

describe('AC3: GST rounding over several notes (review of #54)', () => {
  it('rounds on the running total, so many small write-offs never take more GST than the invoice and the last one still goes through', async () => {
    const { batch, invoiceId, seller } = await invoiced({ paddles: 1, seller: registered }); // 5400 + 540
    const notes = [];
    for (const cents of [2695, 2695, 5, 5]) notes.push((await documentByNumber(t.db, (await writeOff(batch.reference, [[0, cents]], { seller })).noteNumber))!.snapshot);
    expect(notes.map((n) => n.gstCents)).toEqual([270, 269, 1, 0]); // 269.5 → 270; 539 → 539 (269 more); 539.5 → 540 (1 more); the rest: 0
    expect(notes.reduce((n, x) => n + x.gstCents, 0)).toBe(540);
    expect(notes.reduce((n, x) => n + x.totalCents, 0)).toBe(5940);
    expect(await invoiceBalance(t.db, invoiceId)).toMatchObject({ balanceCents: 0 });
  });
});

describe('AC5 and AC6: the admin', () => {
  it('writes off from the batch page; the Clubs list marks the club; the club page and the invoice page show what and why', async () => {
    const { clubId, batch, number } = await invoiced({ paddles: 2 });
    const other = await createClub(t.db, { name: 'Calm PC', billingName: 'Sam', billingEmail: 'sam@test.picklemypaddle.com', billingAddress: '2 Court St', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
    const admin = await makeAdmin(t);
    let page = await (await admin.get(`/admin/batches/${batch.reference}`)).text();
    expect(page).toContain('Write off part of the invoice');
    expect(page).toContain('Nothing written off.');
    let clubs = await (await admin.get('/admin/clubs')).text();
    expect(clubs).not.toContain('data-testid="disputed-mark"');

    const bad = await admin.post(`/admin/batches/${batch.reference}/write-off`, { line0: '20', reason: '' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('Give the reason for the write-off');
    const r = await admin.post(`/admin/batches/${batch.reference}/write-off`, { line0: 'A$20.50', reason: 'Club <b>upset</b> about the wait' });
    expect(r.headers.get('location')).toContain('done=written_off');
    page = await (await admin.get(`/admin/batches/${batch.reference}`)).text();
    expect(page).toContain('Club &lt;b&gt;upset&lt;/b&gt; about the wait');
    expect(page).toContain('A$20.50');

    // AC5: the marker, with words for screen readers, on the disputed club only.
    clubs = await (await admin.get('/admin/clubs')).text();
    const row = (name: string) => clubs.split('<tr>').find((x) => x.includes(`>${name}<`))!;
    expect(row('Inner West PC')).toContain('<span aria-hidden="true">*</span><span class="vh"> (has a disputed invoice)</span>');
    expect(row('Calm PC')).not.toContain('disputed');
    expect(clubs).toContain('* has a disputed invoice');
    expect(await disputedClubIds(t.db)).toEqual(new Set([clubId]));
    expect(other.id).not.toBe(clubId);

    // AC6: the club page's section, and the invoice's admin page.
    const clubPage = await (await admin.get(`/admin/clubs/${clubId}`)).text();
    expect(clubPage).toContain('Disputed invoices');
    // SCRUM-125: one row per invoice (batch, original, written off, charged); the notes and reasons open from it.
    const disputedRow = clubPage.split('<tr').find((x) => x.includes(`id="disputed-${number}"`))!;
    expect(disputedRow).toContain(`<a href="/admin/batches/${batch.reference}">${batch.reference}</a>`);
    expect(disputedRow).toMatch(/<td class="num">A\$108<\/td><td class="num">A\$20\.50<\/td><td class="num">A\$87\.50<\/td>/);
    expect(disputedRow).toContain('<details><summary>1 write-off</summary>');
    expect(clubPage).toContain('about the wait');
    expect(await (await admin.get(`/admin/clubs/${other.id}`)).text()).not.toContain('Disputed invoices');
    const invoicePage = await (await admin.get(`/admin/documents/${number}`)).text();
    expect(invoicePage).toContain('Written off (for you only)');
    expect(invoicePage).toContain('about the wait');
    expect(invoicePage).toMatch(/<div class="no-print"><h2>Written off/);
  });
});
