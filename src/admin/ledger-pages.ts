/** The admin's ledger (SCRUM-86): a financial year's entries and totals, expenses, reversals, the CSVs and the Stripe check. */
import {
  fyFirstDay, fyLabel, fyLastDay, MAX_DESCRIPTION, MAX_LOCATION, MAX_REASON, MAX_SUPPLIER, METHOD_LABELS, summarise, type LedgerEntry, type LedgerKind,
} from '../ledger/ledger.js';
import type { StripeCheck } from '../ledger/stripe-check.js';
import { calendarDay, html, type Html } from './html.js';
import { layout, type Flash, type PageContext } from './pages.js';
import { pageOf, ROWS_CHOICES, tableBlock } from './table.js';

const csrfField = (ctx: PageContext) => html`<input type="hidden" name="_csrf" value="${ctx.admin.csrf}">`;
const flashBox = (flash?: Flash) =>
  flash ? html`<p class="flash ${flash.kind}" role="${flash.kind === 'error' ? 'alert' : 'status'}">${flash.text}</p>` : '';

const KIND_LABELS: Record<LedgerKind, string> = { income: 'Income', refund: 'Refund', fee: 'Fee', expense: 'Expense' };
/** Signed, with cents: the ledger's money out is negative. */
const money = (cents: number) => `${cents < 0 ? '−' : ''}A$${(Math.abs(cents) / 100).toFixed(2)}`;

export const LEDGER_DEFAULT_ROWS = 25;

export interface LedgerQuery {
  fy: number;
  page: number;
  rows: number;
}

export function parseLedgerQuery(get: (name: string) => string | undefined, currentFy: number): LedgerQuery {
  const fy = /^20\d\d$/.test(get('fy') ?? '') ? Number(get('fy')) : currentFy;
  const rows = Number(get('rows'));
  const page = /^[1-9]\d{0,5}$/.test(get('page') ?? '') ? Number(get('page')) : 1;
  return { fy, page, rows: (ROWS_CHOICES as readonly number[]).includes(rows) ? rows : LEDGER_DEFAULT_ROWS };
}

export interface ExpenseForm {
  values: Record<string, string>;
}

function expenseForm(ctx: PageContext, categories: readonly string[], today: string, form?: ExpenseForm): Html {
  const v = (name: string) => form?.values[name] ?? '';
  const opt = (value: string, label: string, current: string) => html`<option value="${value}"${value === current ? html` selected` : ''}>${label}</option>`;
  return html`<details class="action"${form ? html` open` : ''}><summary>Add an expense</summary>
<form method="post" action="/admin/ledger/expenses">
  ${csrfField(ctx)}
  <label>Date paid<input type="date" name="date" required max="${today}" value="${v('date') || today}"></label>
  <label>Supplier<input name="supplier" required maxlength="${MAX_SUPPLIER}" value="${v('supplier')}"></label>
  <label>Category<select name="category" required>${opt('', 'Choose…', v('category'))}${categories.map((c) => opt(c, c, v('category')))}</select></label>
  <label>What it was (optional)<input name="description" maxlength="${MAX_DESCRIPTION}" value="${v('description')}"></label>
  <label>Amount paid, A$<input name="amount" required inputmode="decimal" value="${v('amount')}"></label>
  <label>GST paid, A$ (0 while we aren’t registered; then as on the supplier’s tax invoice)<input name="gst" inputmode="decimal" value="${v('gst') || '0'}"></label>
  <label>How it was paid<select name="method">${(['card', 'bank', 'cash'] as const).map((m) => opt(m, METHOD_LABELS[m], v('method') || 'card'))}</select></label>
  <label class="check"><input type="checkbox" name="receiptKept" value="yes"${v('receiptKept') === 'yes' ? html` checked` : ''}> Tax invoice or receipt kept</label>
  <label>Where it’s kept (optional)<input name="receiptLocation" maxlength="${MAX_LOCATION}" value="${v('receiptLocation')}"></label>
  <label>Stripe id (only for a charge of Stripe’s own that the Stripe check lists)<input name="stripeId" maxlength="104" value="${v('stripeId')}" placeholder="txn_…"></label>
  <p class="small">Don’t put a customer’s name or details here: the ledger is kept even after a customer is erased.</p>
  <button type="submit">Add expense</button>
</form></details>`;
}

function stripeSection(q: LedgerQuery, stripeConfigured: boolean, check?: StripeCheck, error?: string): Html {
  if (!stripeConfigured) return html`<h2>Stripe</h2><p>Payments aren’t set up here, so there is nothing to check against.</p>`;
  if (!check) {
    return html`<h2 id="stripe">Stripe</h2><p>Compare this year with Stripe’s own records and list its transfers to the bank.</p>${error ? html`<p class="flash error" role="alert">${error}</p>` : ''}
<form method="get" action="/admin/ledger#stripe"><input type="hidden" name="fy" value="${q.fy}"><input type="hidden" name="check" value="stripe"><button type="submit" class="secondary">Check against Stripe</button></form>`;
  }
  return html`<h2 id="stripe">Stripe</h2>
${check.missing.length === 0
    ? html`<p class="flash done" role="status">All ${check.checked} Stripe balance transactions in ${fyLabel(q.fy)} are accounted for.</p>`
    : html`<p class="flash warn" role="status">${check.missing.length} Stripe ${check.missing.length === 1 ? 'item has' : 'items have'} no matching ledger entry.</p>
<div class="scroll" role="region" aria-label="Stripe items without an entry" tabindex="0"><table data-testid="stripe-missing"><thead><tr><th scope="col">Date</th><th scope="col">Stripe id</th><th scope="col">Problem</th><th scope="col" class="num">Amount</th></tr></thead>
<tbody>${check.missing.map((m) => html`<tr><td>${calendarDay(m.date)}</td><td>${m.id}</td><td>${m.what}</td><td class="num">${money(m.amountCents)}</td></tr>`)}</tbody></table></div>`}
<h3>Transfers to the bank</h3>
<p class="small">Payouts aren’t income: match them with the bank statement.</p>
${check.payouts.length === 0
    ? html`<p>No payouts in ${fyLabel(q.fy)}.</p>`
    : html`<p><a href="/admin/ledger/payouts-FY${fyLabel(q.fy)}.csv">payouts-FY${fyLabel(q.fy)}.csv</a></p>
<div class="scroll" role="region" aria-label="Payouts" tabindex="0"><table data-testid="payouts"><thead><tr><th scope="col">Date</th><th scope="col">Stripe id</th><th scope="col" class="num">Amount</th></tr></thead>
<tbody>${check.payouts.map((p) => html`<tr><td>${calendarDay(p.date)}</td><td>${p.id}</td><td class="num">${money(p.amountCents)}</td></tr>`)}</tbody></table></div>`}`;
}

export function ledgerPage(
  ctx: PageContext,
  data: {
    query: LedgerQuery;
    years: number[];
    entries: LedgerEntry[];
    categories: readonly string[];
    today: string;
    stripeConfigured: boolean;
    check?: StripeCheck;
    checkError?: string;
    form?: ExpenseForm;
    noFee: number;
  },
  flash?: Flash,
): string {
  const { query: q, entries } = data;
  const label = fyLabel(q.fy);
  // Newest first on screen; the CSV is oldest first.
  const shown = pageOf([...entries].reverse(), q.rows, q.page);
  const totals = summarise(entries);
  const total = totals.reduce((t, r) => ({ gross: t.gross + r.grossCents, gst: t.gst + r.gstCents }), { gross: 0, gst: 0 });
  const table = html`<table data-testid="ledger"><thead><tr><th scope="col">Entry</th><th scope="col">Date</th><th scope="col">Type</th><th scope="col">Category</th><th scope="col">Description</th><th scope="col">Method</th><th scope="col" class="num">Total</th><th scope="col" class="num">GST</th></tr></thead>
<tbody>${shown.rows.map((e) => html`<tr><td><a href="/admin/ledger/entries/${e.id}">${e.id}</a>${e.reversedById ? html` <span class="badge">Reversed</span>` : ''}</td><td>${calendarDay(e.date)}</td><td>${KIND_LABELS[e.kind]}</td><td>${e.category}</td><td>${e.description}${e.supplier ? html`<br><span class="small">${e.supplier}</span>` : ''}</td><td>${METHOD_LABELS[e.method]}</td><td class="num">${money(e.grossCents)}</td><td class="num">${money(e.gstCents)}</td></tr>`)}</tbody></table>`;
  return layout(
    ctx,
    'Ledger',
    html`${flashBox(flash)}
<h1>Ledger</h1>
<p class="small">Cash basis: money is counted the day it moves. Entries are never edited; a mistake is reversed. Money out is shown as a minus. A financial year runs from 1 July to 30 June.</p>
<form class="list-options" method="get" action="/admin/ledger"><label>Financial year <select name="fy">${data.years.map((y) => html`<option value="${y}"${y === q.fy ? html` selected` : ''}>${fyLabel(y)}</option>`)}</select></label><button type="submit" class="secondary">Show</button></form>
<p>For the accountant, ${calendarDay(fyFirstDay(q.fy))} to ${calendarDay(fyLastDay(q.fy))}: <a href="/admin/ledger/ledger-FY${label}.csv">ledger-FY${label}.csv</a> (every entry) · <a href="/admin/ledger/summary-FY${label}.csv">summary-FY${label}.csv</a> (totals)</p>
${expenseForm(ctx, data.categories, data.today, data.form)}
<h2>Totals for ${label}</h2>
${data.noFee > 0 ? html`<p class="flash warn">${data.noFee} card ${data.noFee === 1 ? 'payment' : 'payments'} in ${label} ${data.noFee === 1 ? 'has' : 'have'} no Stripe fee yet, so the totals and files don’t include ${data.noFee === 1 ? 'it' : 'them'}. The service keeps asking Stripe.</p>` : ''}
${entries.length === 0
      ? html`<p>Nothing in ${label} yet.</p>`
      : html`<div class="scroll" role="region" aria-label="Totals" tabindex="0"><table data-testid="ledger-totals"><thead><tr><th scope="col">Type</th><th scope="col">Category</th><th scope="col" class="num">Entries</th><th scope="col" class="num">Total</th><th scope="col" class="num">GST</th></tr></thead>
<tbody>${totals.map((r) => html`<tr><td>${KIND_LABELS[r.kind]}</td><td>${r.category}</td><td class="num">${r.count}</td><td class="num">${money(r.grossCents)}</td><td class="num">${money(r.gstCents)}</td></tr>`)}
<tr><th scope="row" colspan="3">In less out</th><td class="num">${money(total.gross)}</td><td class="num">${money(total.gst)}</td></tr></tbody></table></div>
<h2 id="entries">Entries</h2>
${tableBlock({
        label: 'Ledger entries', id: 'ledger', table, shown, total: entries.length,
        pageHref: (n) => `/admin/ledger?fy=${q.fy}&rows=${q.rows}&page=${n}#entries`,
        rows: { action: '/admin/ledger#entries', name: 'rows', value: q.rows, hidden: html`<input type="hidden" name="fy" value="${q.fy}">` },
      })}`}
${stripeSection(q, data.stripeConfigured, data.check, data.checkError)}`,
  );
}

export function ledgerEntryPage(ctx: PageContext, e: LedgerEntry, fy: number, flash?: Flash): string {
  const row = (name: string, value: string | Html | null) => (value ? html`<dt>${name}</dt><dd>${value}</dd>` : '');
  return layout(
    ctx,
    `Ledger entry ${e.id}`,
    html`<p><a href="/admin/ledger?fy=${fy}">← Ledger</a></p>
${flashBox(flash)}
<h1>Ledger entry ${e.id}</h1>
<dl>
${row('Date', calendarDay(e.date))}${row('Type', KIND_LABELS[e.kind])}${row('Category', e.category)}${row('Description', e.description)}
${row('Reference', e.reference)}${row('Method', METHOD_LABELS[e.method])}${row('Total', money(e.grossCents))}${row('GST', money(e.gstCents))}${row('Net', money(e.grossCents - e.gstCents))}
${row('Source', e.source)}${row('Supplier', e.supplier)}${row('Receipt kept', e.receiptKept === null ? null : e.receiptKept ? 'Yes' : 'No')}${row('Where it’s kept', e.receiptLocation)}
${row('Entered by', e.enteredBy)}${row('Reverses', e.reversesId ? html`<a href="/admin/ledger/entries/${e.reversesId}">entry ${e.reversesId}</a>` : null)}${row('Reason', e.reason)}
${row('Reversed by', e.reversedById ? html`<a href="/admin/ledger/entries/${e.reversedById}">entry ${e.reversedById}</a>` : null)}
</dl>
${e.reversesId || e.reversedById
      ? ''
      : html`<details class="action"><summary>Reverse this entry</summary>
<form method="post" action="/admin/ledger/entries/${e.id}/reverse">
  ${csrfField(ctx)}
  <p class="small">Adds the exact opposite, dated today. This entry stays as it is. It changes the books only: no money moves and no order or invoice changes.</p>
  <label>Reason<input name="reason" required maxlength="${MAX_REASON}"></label>
  <p class="small">Don’t put a customer’s name or details in the reason: the ledger is kept even after a customer is erased.</p>
  <button type="submit">Reverse entry ${e.id}</button>
</form></details>`}`,
  );
}
