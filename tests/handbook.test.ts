/**
 * SCRUM-121: the admin handbook covers the admin. Every screen and button (route) is named here
 * with the handbook page that explains it and the words that page uses for it, or is listed as not
 * documented, with the reason. A new route fails this test until it is one or the other; so does a
 * renamed button or a page that stops mentioning it. Every order, batch and club status is in the
 * handbook too.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_LABELS } from '../src/admin/data.js';
import { BATCH_STATUS_LABELS } from '../src/clubs/clubs.js';
import { STATUS_LABELS as CLUB_STATUS_LABELS } from '../src/clubs/model.js';
import { STATUS_LABELS as CUSTOMER_STATUS_LABELS } from '../src/orders/model.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, type TestApp } from './helpers/app.js';

const DIR = path.resolve('docs/admin-handbook');
/** A page as it reads: no bold or italic marks, one space between words. */
const read = (page: string) => readFileSync(path.join(DIR, `${page}.md`), 'utf8').replace(/[*_]{1,2}(?=\S)|(?<=\S)[*_]{1,2}/g, '').replace(/\s+/g, ' ');
const source = readdirSync('src/admin').map((f) => readFileSync(path.join('src/admin', f), 'utf8')).join('\n');

/** Route → [handbook page, the admin's words as that page writes them, the same words in the code where the button's text is built]. */
const COVERED: Record<string, [string, string, string?]> = {
  'GET /admin/orders': ['routine', 'Waiting on you'],
  'GET /admin/orders/:ref': ['direct-order', 'Next step'],
  'POST /admin/orders/:ref/status': ['direct-order', 'Move to Accepted', 'Move to '],
  'POST /admin/orders/:ref/reinstate': ['troubleshooting', 'Reinstate as paid'],
  'POST /admin/orders/:ref/notes': ['direct-order', 'Add a note'],
  'POST /admin/orders/:ref/retention': ['privacy', 'Save the extension'],
  'GET /admin/documents': ['payments', 'Documents'],
  'GET /admin/documents/:number': ['payments', 'Documents'],
  'GET /admin/retention': ['privacy', 'Retention'],
  'GET /admin/erase': ['privacy', 'Erase a customer'],
  'POST /admin/erase/preview': ['privacy', 'Show what would be erased'],
  'POST /admin/erase/confirm': ['privacy', 'Erase now'],
  'POST /admin/outbox/:id/retry': ['something-wrong', 'Retry'],
  'GET /admin/codes': ['settings', 'Discount codes'],
  'POST /admin/codes': ['settings', 'Create codes'],
  'GET /admin/codes/:id': ['settings', 'Deactivate'],
  'POST /admin/codes/:id/active': ['settings', 'Reactivate'],
  'POST /admin/codes/:id/note': ['settings', 'note'],
  'GET /admin/ledger': ['ledger', 'Financial year'],
  'POST /admin/ledger/expenses': ['ledger', 'Add an expense'],
  'GET /admin/ledger/entries/:id': ['ledger', 'Reverse this entry'],
  'POST /admin/ledger/entries/:id/reverse': ['ledger', 'Reverse entry'],
  'GET /admin/ledger/:file': ['ledger', 'summary-FY'],
  'GET /admin/pickups': ['clubs', 'To answer'],
  'GET /admin/pickups/:ref': ['clubs', 'Accept and email the club'],
  'POST /admin/pickups/:ref/accept': ['clubs', 'Accept and email the club'],
  'POST /admin/pickups/:ref/reject': ['clubs', 'Reject and email the club'],
  'POST /admin/pickups/:ref/cancel': ['clubs', 'Cancel and email the club'],
  'POST /admin/pickups/:ref/collect': ['clubs', 'Record the batch'],
  'GET /admin/link-requests/:day': ['clubs-troubleshooting', 'Email me my club link'],
  'GET /admin/clubs': ['clubs', 'Leads and pipeline'],
  'POST /admin/clubs': ['clubs', 'Add club'],
  'POST /admin/agreements/send': ['clubs', 'to the ticked clubs'],
  'GET /admin/clubs/:id': ['clubs', 'Club Change Log'],
  'POST /admin/clubs/:id': ['clubs', 'Edit the club’s details'],
  'POST /admin/clubs/:id/active': ['clubs', 'Make inactive'],
  'POST /admin/clubs/:id/stage': ['clubs', 'Move to Meeting arranged', 'Move to '],
  'POST /admin/clubs/:id/meeting': ['clubs', 'Save meeting'],
  'POST /admin/clubs/:id/agreement/send': ['clubs', 'Send agreement'],
  'POST /admin/clubs/:id/agreement/accept': ['clubs', 'Record acceptance'],
  'POST /admin/clubs/:id/link/send': ['clubs', 'Send club link'],
  'POST /admin/clubs/:id/link/replace': ['clubs', 'Replace club link'],
  'POST /admin/clubs/:id/batches': ['clubs', 'Record a batch received'],
  'GET /admin/batches': ['clubs', 'Open batches'],
  'GET /admin/batches/:ref': ['payments', 'Write-offs'],
  'POST /admin/batches/:ref/invoice': ['clubs', 'Invoice the club'],
  'POST /admin/batches/:ref/arrived': ['clubs', 'Confirm it arrived'],
  'POST /admin/batches/:ref/reject-box': ['clubs-troubleshooting', 'It isn’t coming, or wasn’t agreed: reject'],
  'POST /admin/batches/:ref/return-label': ['clubs-troubleshooting', 'return label'],
  'POST /admin/batches/:ref/return': ['clubs', 'Mark returned'],
  'POST /admin/batches/:ref/payments': ['clubs', 'Record payment'],
  'POST /admin/batches/:ref/write-off': ['payments', 'Write off and issue the note'],
  'POST /admin/batches/:ref/refunds/owed-again': ['payments', 'The club owes this again'],
  'POST /admin/batches/:ref/refunds': ['payments', 'Record refund'],
  'POST /admin/batches/:ref/cancel': ['clubs', 'Cancel this batch'],
  'POST /admin/batches/:ref/notes': ['clubs', 'Save notes'],
  'GET /admin/docs': ['index', 'admin handbook'],
};

/** Not documented, and why. */
const NOT_DOCUMENTED: Record<string, string> = {
  'POST /admin/orders/:ref/review-reminder-test': 'a test tool on staging only (named in what the direct-order page leaves out)',
  'GET /admin': 'goes to Orders',
  'GET /admin/': 'goes to Orders',
  'GET /admin/admin.css': 'the style sheet',
  'GET /admin/admin.js': 'the script',
  'GET /admin/photos/:id': 'a picture on a page',
  'GET /admin/docs/:guide': 'the documentation itself',
  'GET /admin/docs/:guide/:page': 'the documentation itself',
  'GET /admin/docs/:guide/images/:file': 'the documentation itself',
};

let t: TestApp;
let routes: string[];
beforeAll(async () => {
  t = await makeApp();
  const { app } = await makeAdmin(t);
  routes = [...new Set(app.routes.filter((r) => r.method !== 'ALL' && r.path.startsWith('/admin')).map((r) => `${r.method} ${r.path}`))];
});
afterAll(() => t.close());

describe('the admin handbook covers the admin (SCRUM-121)', () => {
  it('every route is documented or listed as not', () => {
    const listed = [...Object.keys(COVERED), ...Object.keys(NOT_DOCUMENTED)];
    expect({ unlisted: routes.filter((r) => !listed.includes(r)), gone: listed.filter((r) => !routes.includes(r)) }).toEqual({ unlisted: [], gone: [] });
  });

  it('each page says the words for what it covers, and they are still the admin’s words', () => {
    const wrong = Object.entries(COVERED).flatMap(([route, [page, words, inCode = words]]) => [
      ...(read(page).includes(words) ? [] : [`${route}: ${page}.md doesn’t say “${words}”`]),
      // A page or note can be named in the handbook's own words; a button or heading must be the admin's.
      ...(route.startsWith('GET /admin/docs') || source.toLowerCase().includes(inCode.toLowerCase()) ? [] : [`${route}: the admin no longer says “${words}”`]),
    ]);
    expect(wrong).toEqual([]);
  });

  it('every order, batch and club status is in the handbook', () => {
    const all = readdirSync(DIR).filter((f) => f.endsWith('.md')).map((f) => read(f.slice(0, -3))).join(' ');
    const missing = [...Object.values(ADMIN_LABELS), ...Object.values(BATCH_STATUS_LABELS), ...Object.values(CLUB_STATUS_LABELS)].filter((s) => !all.includes(s));
    expect(missing).toEqual([]);
  });

  // AC3: each procedure names what the club sees and receives.
  it('every step of the club path says what the club sees', () => {
    const steps = readFileSync(path.join(DIR, 'clubs.md'), 'utf8').split(/^## /m).filter((s) => /^\d\. /.test(s));
    expect(steps).toHaveLength(9);
    expect(steps.filter((s) => !s.includes('**Club view:**')).map((s) => s.split('\n')[0])).toEqual([]);
  });

  it('no customer is told a payment link was sent: no email carries one', () => {
    expect(CUSTOMER_STATUS_LABELS.accepted).toBe('Accepted: ready to pay');
    for (const file of ['docs/admin-handbook/direct-order.md', 'docs/customer-guide/your-order.md']) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/payment link sent/i);
    }
  });

  it('the production questions are answered, and the ledger points are settled (SCRUM-44)', () => {
    const page = (f: string) => readFileSync(`docs/admin-handbook/${f}`, 'utf8');
    // Production equivalents, who changes settings, how to add a login: each points at the infra playbook.
    expect(page('something-wrong.md')).toContain('runbooks/disaster-recovery.md');
    expect(page('something-wrong.md')).toContain('runbooks/deployment-guide.md');
    expect(page('settings.md')).toContain('runbooks/run-sheets.md');
    expect(page('signing-in.md')).toContain('runbooks/run-sheets.md');
    // The accountant's confirmation (reported 20 Dec 2026) is recorded; no open question is left on these points.
    for (const f of ['signing-in.md', 'settings.md', 'something-wrong.md', 'ledger.md', 'payments.md']) {
      expect(page(f).match(/\[To confirm[^\]]*\]/g) ?? [], f).toEqual(f === 'payments.md' ? ['[To confirm: how you want a disputed card charge handled]'] : []);
    }
    expect(page('ledger.md')).toContain('accountant confirmed');
    expect(page('payments.md')).toContain('accountant confirmed the issue-date rule');
  });
});
