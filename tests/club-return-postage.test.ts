/**
 * SCRUM-115: return postage on posted club batches (decided 8 Dec 2026). We pay it when at least 2
 * paddles in the batch were re-gritted; otherwise the club does, unless it put a prepaid return label
 * in the box. Only for clubs that accepted agreement 0.6 or later.
 *
 *  AC1 agreement 0.6 is a new version (0.5 untouched) with 5.3A, 5.5 and 7.3 reworded.
 *  AC2 "Club included a return label" when recording a posted batch; shown, and changeable until invoiced.
 *  AC3 1 paddle re-gritted, no label: a "Return postage" line at the standard price, changeable with a reason.
 *  AC4 none re-gritted, no label: a postage-only invoice; the batch can't go back unpaid. With a label it goes straight back.
 *  AC5 no return postage with 2+ re-gritted, a pickup, a label, or a club on 0.5 (with a warning).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { AGREEMENT_VERSIONS, agreementLines, agreementSha, liveAgreement, versionByNumber } from '../src/clubs/agreement-versions.js';
import { recordAcceptance, sendAgreement } from '../src/clubs/agreements.js';
import { createBatch, createClub, findBatch, invoiceBatch, returnBatch, setReturnLabel, standardPostage } from '../src/clubs/clubs.js';
import { recordClubPayment } from '../src/clubs/payments.js';
import { FREE_RETURN_MIN_REGRITTED, returnPostageCase } from '../src/clubs/return-postage.js';
import { DEFAULT_SELLER } from '../src/documents/documents.js';
import { processOutbox } from '../src/email/outbox.js';
import type { EmailMessage } from '../src/email/sender.js';
import { SITE } from './helpers/app.js';
import { clubInvoiceAmounts } from '../src/pricing/terms.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => {
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

const V05 = versionByNumber(5)!;
const V06 = versionByNumber(6)!;

async function app() {
  t = await makeApp();
  t.clock.now = new Date('2026-12-08T01:00:00Z'); // Tue 8 Dec 2026, Sydney
  return t;
}
/** An Active club that has accepted `version` (0.6 by default). */
async function club(version = V06) {
  const c = await createClub(t.db, { name: `Club ${version.label}`, billingName: 'Jo Treasurer', billingEmail: 'jo@test.picklemypaddle.com', billingAddress: '1 Court St\nNewtown NSW 2042', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  const today = t.clock.now;
  t.clock.now = new Date('2026-12-01T00:00:00Z');
  await sendAgreement(t.db, { clubId: c.id, isProduction: false, now: t.clock.now, versions: AGREEMENT_VERSIONS.filter((v) => v.version <= version.version) });
  t.clock.now = today;
  await recordAcceptance(t.db, { clubId: c.id, version: String(version.version), acceptedOn: '2026-12-01', acceptedBy: 'Jo', note: '', now: t.clock.now });
  return c;
}
const posted = (clubId: string, paddleCount: number, returnLabel = false) =>
  createBatch(t.db, { clubId, collectedOn: '2026-12-07', paddleCount, notes: null, now: t.clock.now, method: 'post', returnLabel });
const deps = () => ({ db: t.db, now: t.clock.now, seller: DEFAULT_SELLER, isProduction: false });
const standard = (paddles: number) => (standardPostage(paddles, '2042', '2026-12-08') as { cents: number }).cents;
const invoiceOf = async (reference: string) => {
  const { rows } = await t.db.query<{ snapshot: string }>(
    `SELECT d.snapshot FROM documents d JOIN batches b ON b.id = d.batch_id WHERE b.reference = $1 AND d.kind = 'invoice'`,
    [reference],
  );
  return rows[0] ? (JSON.parse(rows[0].snapshot) as { lines: { description: string; amountCents: number }[]; totalCents: number }) : null;
};
const invoiceEmail = async () => {
  const sent: EmailMessage[] = [];
  await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: ['jo@test.picklemypaddle.com'], siteUrl: SITE, adminUrl: null }, now: () => t.clock.now });
  return sent.find((m) => / Invoice \S+-INV-/.test(m.subject))!;
};
const returnLine = (s: { lines: { description: string; amountCents: number }[] }) => s.lines.find((l) => l.description.startsWith('Return postage'));

describe('the rule', () => {
  it('charges the club only when posted, fewer than 2 re-gritted, no label and agreement 0.6 or later', () => {
    const post = { method: 'post' as const, returnLabel: false };
    expect(FREE_RETURN_MIN_REGRITTED).toBe(2);
    expect(returnPostageCase({ ...post, regritted: 0 }, 6)).toBe('charged');
    expect(returnPostageCase({ ...post, regritted: 1 }, 7)).toBe('charged');
    expect(returnPostageCase({ ...post, regritted: 2 }, 6)).toBe('ours');
    expect(returnPostageCase({ ...post, regritted: 1, returnLabel: true }, 6)).toBe('label');
    expect(returnPostageCase({ ...post, regritted: 1 }, 5)).toBe('old_agreement');
    expect(returnPostageCase({ ...post, regritted: 1 }, null)).toBe('old_agreement');
    expect(returnPostageCase({ method: 'pickup', returnLabel: false, regritted: 0 }, 6)).toBe('pickup');
  });

  it('adds return postage before GST, and allows an invoice for the postage alone', () => {
    expect(clubInvoiceAmounts(1, 5400, 'not_registered', 0, 1500)).toEqual({ subtotalCents: 6900, gstCents: 0, totalCents: 6900 });
    expect(clubInvoiceAmounts(0, 5400, 'gst_exclusive', 0, 1500)).toEqual({ subtotalCents: 1500, gstCents: 150, totalCents: 1650 });
    expect(() => clubInvoiceAmounts(0, 5400, 'not_registered', 0, 0)).toThrow(/at least one paddle/);
    expect(() => clubInvoiceAmounts(0, 5400, 'not_registered', 100, 1500)).toThrow(/allowance/);
  });
});

describe('AC1: agreement 0.6', () => {
  it('is a new version after 0.5, live outside production, and 0.5 is unchanged', () => {
    expect(V06.label).toBe('0.6');
    expect(V06.dated).toBe('2026-12-08');
    expect(V06.approvedOn).toBeNull(); // Attila approves the wording on staging
    expect(liveAgreement(false)?.version).toBe(6);
    expect(agreementLines(V05).join('\n')).toContain('We pay the postage back to the club, for every batch.');
    expect(agreementSha(V05)).toBe(agreementSha(versionByNumber(5)!)); // the same object, untouched
  });

  it('says who pays the return postage, and the invoice and return follow', () => {
    const text = agreementLines(V06).join('\n');
    expect(text).toContain('this is version 0.6, dated 8 December 2026');
    expect(text).toContain('5.3A Return postage. We pay the postage back to the club when we re-grit at least 2 paddles in the batch.');
    expect(text).toContain('If the club puts a prepaid return postage label in the box, we use it instead, and no return postage is charged.');
    expect(text).toContain('or straight away when there is nothing to invoice');
    expect(text).toContain('If no paddle was re-gritted and the club owes the return postage, the invoice is for the return postage alone.');
    expect(text).not.toContain('for every batch');
  });
});

describe('AC2: the return label', () => {
  it('is saved when a posted batch is recorded, refused on a pickup, and changeable until invoiced', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 3, true);
    expect(b.returnLabel).toBe(true);
    await expect(createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-07', paddleCount: 3, notes: null, now: t.clock.now, method: 'pickup', returnLabel: true })).rejects.toMatchObject({ code: 'bad_label' });
    await setReturnLabel(t.db, b.reference, false, t.clock.now);
    expect((await findBatch(t.db, b.reference))!.returnLabel).toBe(false);
    await invoiceBatch(deps(), { reference: b.reference, unchangedCount: 0 });
    await expect(setReturnLabel(t.db, b.reference, true, t.clock.now)).rejects.toMatchObject({ code: 'label_fixed' });
  });

  it('is a tick box on the record form, shown on the batch page, and changed from there', async () => {
    await app();
    const c = await club();
    const a = await makeAdmin(t);
    expect(await (await a.get(`/admin/clubs/${c.id}`)).text()).toContain('name="returnLabel" value="yes"');
    const res = await a.post(`/admin/clubs/${c.id}/batches`, { method: 'post', collectedOn: '2026-12-07', paddleCount: '2', turnaround: '10', returnLabel: 'yes' });
    expect(res.status).toBe(303);
    const reference = res.headers.get('location')!.match(/PMPB-[0-9A-Z]{5}/)![0];
    expect(await (await a.get(`/admin/batches/${reference}`)).text()).toContain('The club included a prepaid return label');
    expect((await a.post(`/admin/batches/${reference}/return-label`, { returnLabel: 'no' })).status).toBe(303);
    expect(await (await a.get(`/admin/batches/${reference}`)).text()).toMatch(/data-testid="return-label-fact">None: we post it back/);
  });
});

describe('AC3: one paddle re-gritted, no label', () => {
  it('adds a Return postage line at the standard price', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 3);
    const r = await invoiceBatch(deps(), { reference: b.reference, unchangedCount: 2 });
    expect(r.returnPostageCents).toBe(standard(3));
    const inv = (await invoiceOf(b.reference))!;
    expect(returnLine(inv)!.amountCents).toBe(standard(3));
    expect(inv.totalCents).toBe(5400 + standard(3));
  });

  it('takes a changed price only with a reason, and keeps the reason', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 3);
    await expect(invoiceBatch(deps(), { reference: b.reference, unchangedCount: 2, returnPostageCents: 999 })).rejects.toMatchObject({ code: 'reason_needed' });
    await expect(invoiceBatch(deps(), { reference: b.reference, unchangedCount: 2, returnPostageCents: 0, returnPostageReason: 'x' })).rejects.toMatchObject({ code: 'bad_return_postage' });
    await invoiceBatch(deps(), { reference: b.reference, unchangedCount: 2, returnPostageCents: 999, returnPostageReason: 'Satchel was cheaper' });
    expect(returnLine((await invoiceOf(b.reference))!)!.amountCents).toBe(999);
    expect((await findBatch(t.db, b.reference))!.returnPostageReason).toBe('Satchel was cheaper');
  });

  it('keeps the 6+ postage allowance off the paddle as well', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 6);
    const r = await invoiceBatch(deps(), { reference: b.reference, unchangedCount: 5, postageAllowanceCents: 1000 });
    expect(r).toMatchObject({ postageAllowanceCents: 1000, returnPostageCents: standard(6) });
    expect((await invoiceOf(b.reference))!.totalCents).toBe(5400 - 1000 + standard(6));
  });

  it('takes the amount and reason from the admin form', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 3);
    const a = await makeAdmin(t);
    const page = await (await a.get(`/admin/batches/${b.reference}`)).text();
    expect(page).toContain('data-testid="return-postage"');
    expect(page).toContain(`The standard price for 3 paddles is <strong>A$${(standard(3) / 100).toFixed(standard(3) % 100 === 0 ? 0 : 2)}</strong>`);
    expect((await a.post(`/admin/batches/${b.reference}/invoice`, { unchangedCount: '2', returnPostage: '12.50' })).status).toBe(400);
    expect((await a.post(`/admin/batches/${b.reference}/invoice`, { unchangedCount: '2', returnPostage: '12.50', returnPostageReason: 'Bigger box' })).status).toBe(303);
    expect(returnLine((await invoiceOf(b.reference))!)!.amountCents).toBe(1250);
  });
});

describe('AC4: no paddle re-gritted', () => {
  it('issues an invoice for the return postage alone, and the batch goes back only once it is paid', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 2);
    await expect(returnBatch({ db: t.db, now: t.clock.now }, { reference: b.reference, returnedOn: '2026-12-08', unchangedCount: 2 })).rejects.toMatchObject({ code: 'return_postage_owed' });
    await invoiceBatch(deps(), { reference: b.reference, unchangedCount: 2 });
    const inv = (await invoiceOf(b.reference))!;
    expect(inv.lines.map((l) => l.description.split(' (')[0])).toEqual(['Return postage']);
    expect(inv.totalCents).toBe(standard(2));
    await expect(returnBatch({ db: t.db, now: t.clock.now }, { reference: b.reference, returnedOn: '2026-12-08' })).rejects.toMatchObject({ code: 'not_paid' });
    await recordClubPayment(t.db, { batchReference: b.reference, method: 'payid', amountCents: standard(2), paidOn: '2026-12-08', reference: null, by: 'attila', now: t.clock.now });
    await returnBatch({ db: t.db, now: t.clock.now }, { reference: b.reference, returnedOn: '2026-12-08' });
    expect((await findBatch(t.db, b.reference))!.status).toBe('returned');
  });

  it('gives no allowance on a postage-only invoice', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 8);
    expect(await invoiceBatch(deps(), { reference: b.reference, unchangedCount: 8 })).toMatchObject({ postageAllowanceCents: 0, returnPostageCents: standard(8) });
  });

  it('with a return label, goes straight back with nothing to invoice', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 2, true);
    await expect(invoiceBatch(deps(), { reference: b.reference, unchangedCount: 2 })).rejects.toMatchObject({ code: 'nothing_to_invoice' });
    await returnBatch({ db: t.db, now: t.clock.now }, { reference: b.reference, returnedOn: '2026-12-08', unchangedCount: 2 });
    expect((await findBatch(t.db, b.reference))!.status).toBe('returned');
  });

  it('the batch page offers the invoice instead of "return with no invoice"', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 2);
    const page = await (await (await makeAdmin(t)).get(`/admin/batches/${b.reference}`)).text();
    expect(page).toContain('data-testid="postage-owed-note"');
    expect(page).not.toContain('Return, nothing to invoice');
  });
});

describe('AC5: no return postage otherwise', () => {
  it('none with 2 or more re-gritted, with a label, or on a pickup', async () => {
    await app();
    const c = await club();
    const two = await posted(c.id, 3);
    const label = await posted(c.id, 3, true);
    const pickup = await createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-07', paddleCount: 3, notes: null, now: t.clock.now });
    expect((await invoiceBatch(deps(), { reference: two.reference, unchangedCount: 1 })).returnPostageCents).toBe(0);
    expect((await invoiceBatch(deps(), { reference: label.reference, unchangedCount: 2 })).returnPostageCents).toBe(0);
    expect((await invoiceBatch(deps(), { reference: pickup.reference, unchangedCount: 2 })).returnPostageCents).toBe(0);
    for (const b of [two, label, pickup]) expect(returnLine((await invoiceOf(b.reference))!)).toBeUndefined();
  });

  it('none for a club on agreement 0.5, which is warned about on the batch page, and its batch can go back free', async () => {
    await app();
    const c = await club(V05);
    const one = await posted(c.id, 3);
    const none = await posted(c.id, 2);
    expect((await invoiceBatch(deps(), { reference: one.reference, unchangedCount: 2 })).returnPostageCents).toBe(0);
    const page = await (await (await makeAdmin(t)).get(`/admin/batches/${none.reference}`)).text();
    expect(page).toContain('data-testid="old-agreement-postage"');
    expect(page).toContain('has accepted agreement 0.5, before 0.6');
    expect(page).toContain('Return, nothing to invoice');
    await returnBatch({ db: t.db, now: t.clock.now }, { reference: none.reference, returnedOn: '2026-12-08', unchangedCount: 2 });
  });
});

describe('review fixes', () => {
  it('the invoice email shows the return postage, and a postage-only one says so', async () => {
    await app();
    const c = await club();
    const one = await posted(c.id, 3);
    await invoiceBatch(deps(), { reference: one.reference, unchangedCount: 2 });
    const m1 = await invoiceEmail();
    expect(m1.subject).toMatch(/: 1 paddle re-gritted$/);
    expect(m1.text).toContain('Return postage');
    const none = await posted(c.id, 2);
    await invoiceBatch(deps(), { reference: none.reference, unchangedCount: 2 });
    const m0 = await invoiceEmail();
    expect(m0.subject).toContain(`for Club 0.6: return postage for batch ${none.reference}`);
    expect(m0.text).toContain('none of its paddles could be re-gritted');
    expect(m0.text).not.toMatch(/re-gritted: \d+ paddle/);
  });

  it('a batch received before the club accepted 0.6 keeps free return postage', async () => {
    await app();
    const c = await club(V05);
    const b = await createBatch(t.db, { clubId: c.id, collectedOn: '2026-12-03', paddleCount: 2, notes: null, now: t.clock.now, method: 'post' });
    await sendAgreement(t.db, { clubId: c.id, isProduction: false, now: t.clock.now });
    await recordAcceptance(t.db, { clubId: c.id, version: '6', acceptedOn: '2026-12-08', acceptedBy: 'Jo', note: '', now: t.clock.now });
    expect((await invoiceBatch(deps(), { reference: b.reference, unchangedCount: 1 })).returnPostageCents).toBe(0);
    const later = await posted(c.id, 2); // received 7 Dec, before the 8 Dec acceptance: still 0.5
    await returnBatch({ db: t.db, now: t.clock.now }, { reference: later.reference, returnedOn: '2026-12-08', unchangedCount: 2 });
  });

  it('the label can\'t change on a cancelled or returned batch', async () => {
    await app();
    const c = await club();
    const b = await posted(c.id, 2, true);
    await t.db.query(`UPDATE batches SET status = 'cancelled' WHERE reference = $1`, [b.reference]);
    await expect(setReturnLabel(t.db, b.reference, false, t.clock.now)).rejects.toMatchObject({ code: 'label_fixed' });
    expect((await findBatch(t.db, b.reference))!.returnLabel).toBe(true);
  });

  it('5.3A prices the postage to the postcode the code uses', () => {
    expect(agreementLines(V06).join('\n')).toContain('posting that batch back to the club’s venue postcode (or, if none is recorded, the postcode of its billing address) on the invoice date');
  });
});
