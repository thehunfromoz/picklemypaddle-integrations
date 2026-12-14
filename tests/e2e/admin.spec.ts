/**
 * SCRUM-72 e2e: walk an order from Submitted to Completed through the admin, as Attila would on
 * staging; the customer's card payment goes through a faked Stripe (SCRUM-82). Runs on a desktop and a
 * phone-sized screen (AC8).
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { AGREEMENT_VERSIONS } from '../../src/clubs/agreement-versions.js';

/** SCRUM-125: the WCAG 2.2 AA rules the site's pages are held to. */
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const axe = async (page: Page) => expect((await new AxeBuilder({ page }).withTags(WCAG).analyze()).violations).toEqual([]);

/** A <summary> (the button inside its <details> has the same words). */
const summary = (page: Page, text: string) => page.locator('summary', { hasText: new RegExp(`^${text.replace(/[()]/g, '\\$&')}$`) });

/** SCRUM-130 UAT: "Edit the club's details" holds the details, the club link, the agreement and Make inactive. */
const openEdit = (page: Page) => page.getByTestId('edit-section').locator(':scope > summary').click();

async function moveTo(page: Page, label: string, fill?: (page: Page) => Promise<void>) {
  await summary(page, `Move to ${label}`).click(); // opens the <details>
  if (fill) await fill(page);
  await page.getByRole('button', { name: `Move to ${label}` }).click();
  await expect(page.getByRole('status')).toHaveText('Done. The order has moved on.');
  await expect(page.locator('h1 .badge').last()).toHaveText(label);
}

test('walks an order from Submitted to Completed', async ({ page, request }) => {
  await page.goto('/admin');
  await expect(page).toHaveURL(/\/admin\/orders$/);
  await summary(page, '☰ Menu').click(); // SCRUM-111: who is signed in shows in the ☰ menu
  await expect(page.getByText('Signed in through Tailscale as E2E Admin')).toBeVisible();

  await page.goto('/admin/orders?status=submitted');
  // SCRUM-113: the Orders page is a table; newest first.
  const first = page.getByTestId('order-row').first();
  const reference = (await first.locator('a.ref').textContent())!.trim();
  expect(reference).toMatch(/^PMP-[A-Z0-9]{5}$/);
  await expect(first.locator('.badge.test')).toHaveText('TEST');
  await first.locator('a.ref').click();
  await expect(page.locator('h1')).toContainText(reference);

  // The photos load through the admin's own route.
  const photo = page.locator('.paddle img').first();
  await expect(photo).toBeVisible();
  expect(await photo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

  await moveTo(page, 'Questions');
  // SCRUM-81: the calculated postage is filled in; changing it needs a reason.
  await moveTo(page, 'Accepted', async (p) => {
    await expect(p.getByLabel(/Return postage \(A\$\)/)).toHaveValue('18.00');
    await p.getByLabel(/Return postage \(A\$\)/).fill('15');
    await p.getByLabel(/Reason, only if you change the postage/).fill('Both paddles fit the smaller bag');
  });
  await expect(page.getByText('Price (fixed at Accept)')).toBeVisible();
  await expect(page.getByText('Postage overridden (calculated A$18): Both paddles fit the smaller bag')).toBeVisible();

  // SCRUM-82: no "Mark paid (test)"; the customer pays through (faked) Stripe Checkout.
  await expect(page.getByText('Mark paid (test)')).toHaveCount(0);
  await expect(page.getByText('Waiting for the customer to pay: Stripe sets Paid when they do.')).toBeVisible();
  const paid = await request.post(`http://127.0.0.1:${process.env.E2E_HOOK_PORT ?? 4412}/pay/${reference}`);
  expect(paid.status()).toBe(200);
  await page.reload();
  await expect(page.locator('h1 .badge').last()).toHaveText('Paid');
  await expect(page.getByRole('heading', { name: 'Payment' })).toBeVisible();
  await expect(page.getByText('Open in Stripe')).toBeVisible();

  // SCRUM-84: Paid issued the receipt; it opens as a printable page that fits a phone.
  await expect(page.getByRole('heading', { name: 'Receipts and credit notes' })).toBeVisible();
  await page.locator('table.list a', { hasText: /^PMP-INV-\d{4}$/ }).first().click();
  await expect(page.locator('article.doc h1')).toHaveText('Invoice: paid');
  await expect(page.getByText('No GST has been charged')).toBeVisible();
  await expect(page.locator('article.doc')).toContainText('Total');
  await expect(page.locator('article.doc')).toContainText('Return postage1A$15.00A$15.00');
  const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(docOverflow).toBeLessThanOrEqual(0);
  // Printed, the admin's header and links are hidden: only the document is on paper.
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('header.bar')).toBeHidden();
  await page.emulateMedia({ media: 'screen' });
  await page.getByRole('link', { name: '← Documents' }).click();
  await expect(page.getByRole('heading', { name: 'Receipts, invoices and credit notes' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.locator('table.list a', { hasText: reference }).first().click();

  await moveTo(page, 'In queue'); // the arrival date defaults to today
  await moveTo(page, 'Re-gritted');
  await moveTo(page, 'Posted back', (p) => p.getByLabel(/Tracking number/).fill('AP 0000 1111'));
  await moveTo(page, 'Completed');

  await expect(page.getByText('This order is closed.')).toBeVisible();
  const history = page.locator('ol.history li strong');
  await expect(history).toHaveText(['Submitted', 'Questions', 'Accepted', 'Paid', 'In queue', 'Re-gritted', 'Posted back', 'Completed']);
  // The key-moment emails were queued (they are suppressed here: no email provider).
  for (const template of ['accepted', 'payment_received', 'in_queue', 'posted_back']) {
    await expect(page.locator('ul.outbox li', { hasText: template })).toHaveCount(1);
  }

  // Nothing on the page is wider than the screen (Attila works orders from his phone).
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

// SCRUM-113: the Orders table's who-boxes, search and page size work in the browser, and fit a phone.
test('the Orders table: who-boxes, search and rows per page', async ({ page }) => {
  await page.goto('/admin/orders?status=all');
  const reference = (await page.getByTestId('order-row').first().locator('a.ref').textContent())!.trim();
  await expect(page.getByTestId('who-individuals')).toBeChecked();
  await expect(page.getByTestId('who-clubs')).toBeChecked();

  await page.getByTestId('order-search').fill(reference.slice(4).toLowerCase());
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('table.orders a.ref')).toHaveText([reference]);
  // SCRUM-124: Rows is at the foot of the table, like every admin table, and keeps the search.
  await page.getByTestId('page-size').selectOption('25');
  await page.getByTestId('page-size').locator('xpath=ancestor::form').getByRole('button', { name: 'Show' }).click();
  await expect(page.locator('table.orders a.ref')).toHaveText([reference]);
  await expect(page.getByTestId('page-size')).toHaveValue('25');
  await expect(page.getByTestId('order-search')).toHaveValue(reference.slice(4).toLowerCase());

  await page.getByTestId('who-individuals').uncheck();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Nothing here.')).toBeVisible();

  await page.goto('/admin/orders?status=all');
  await page.getByRole('link', { name: 'Paddles' }).click();
  await expect(page.locator('th[aria-sort="ascending"]')).toContainText('Paddles');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test('refuses a rejection without a reason, in the browser and on the server', async ({ page }) => {
  await page.goto('/admin/orders?status=submitted');
  await page.getByTestId('order-row').first().locator('a.ref').click();
  await summary(page, 'Move to Rejected').click();
  // The browser's own check stops an empty reason ...
  await page.getByRole('button', { name: 'Move to Rejected' }).click();
  await expect(page.getByLabel(/Reason, sent to the customer/)).toBeFocused();
  // ... and the server refuses a blank one too.
  await page.getByLabel(/Reason, sent to the customer/).fill('   ');
  await page.getByRole('button', { name: 'Move to Rejected' }).click();
  await expect(page.getByRole('alert')).toContainText('Give the customer a reason');
});

// SCRUM-63 (one form, decided 3 Nov 2026): a shared code, then a batch of one-per-person codes.
test('creates a shared code and a batch of one-per-person codes, then filters the list', async ({ page }) => {
  await page.goto('/admin/orders');
  await summary(page, '☰ Menu').click(); // SCRUM-111: the admin's links are in the ☰ menu
  await page.getByRole('link', { name: 'Discount codes' }).click();
  await expect(page.locator('h1')).toHaveText('Discount codes');
  const run = Date.now().toString(36).toUpperCase().slice(-6);
  const create = page.locator('form', { has: page.getByRole('button', { name: 'Create codes' }) });

  // Only the fields for the kind chosen show (3 Nov): one per person first, by default.
  await expect(create.getByLabel(/^How many codes/)).toBeVisible();
  await expect(create.getByLabel(/^Total uses/)).toBeHidden();
  await expect(create.getByRole('checkbox', { name: /Once per email/ })).toBeHidden();
  const radio = create.getByRole('radio', { name: /One per person/ });
  const box = await radio.boundingBox();
  const legend = await create.locator('legend').boundingBox();
  expect(Math.abs(box!.x - legend!.x)).toBeLessThan(8); // left-aligned with its heading
  await create.getByRole('radio', { name: /Shared: one code/ }).check();
  await expect(create.getByLabel(/^How many codes/)).toBeHidden();
  await expect(create.getByLabel(/^Total uses/)).toBeVisible();
  await create.getByLabel(/^Prefix/).fill(`e2e${run}`);
  await create.getByLabel('What it gives').selectOption('amount');
  await create.getByLabel(/^How much/).fill('10');
  await create.getByLabel(/^Total uses/).fill('25');
  await page.getByRole('button', { name: 'Create codes' }).click();
  await expect(page.getByRole('status')).toHaveText('Code created. Copy it from the heading.');
  await expect(page.locator('h1 .ref')).toHaveText(`E2E${run}`);
  await expect(page.getByText('A$10 off the re-grit · 0 of 25 used · once per email')).toBeVisible();

  await page.getByRole('link', { name: '← Discount codes' }).click();
  await create.getByRole('radio', { name: /One per person/ }).check();
  await create.getByLabel(/^Prefix/).fill(`P${run}`);
  await create.getByLabel(/^How many codes/).fill('3');
  await create.getByLabel('What it gives').selectOption('percent');
  await create.getByLabel(/^How much/).fill('20');
  await create.getByLabel(/^Note/).fill('E2E batch');
  await page.getByRole('button', { name: 'Create codes' }).click();
  await expect(page.getByRole('status')).toHaveText('Codes created: the list shows just this prefix.');
  const listed = page.locator('ul.orders a');
  await expect(listed).toHaveCount(3);
  await expect(listed.first().locator('.ref')).toHaveText(new RegExp(`^P${run}-[A-Z2-9]{8}$`));
  await expect(listed.first()).toContainText('20% off the re-grit · 0 of 1 used');

  await listed.first().click();
  await page.getByLabel(/^Note \(only you see it\)/).fill('E2E player');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByRole('status')).toHaveText('Note saved.');
  await page.getByRole('button', { name: 'Deactivate' }).click();
  await expect(page.locator('h1 .badge')).toHaveText('Inactive');

  await page.goto(`/admin/codes?prefix=P${run}&state=inactive`);
  await expect(page.locator('ul.orders a')).toHaveCount(1);
});

// SCRUM-85: a club and its batch, returned and invoiced, as Attila would on staging.
test('adds a club, records a batch, invoices it, takes payment, then returns it', async ({ page }, testInfo) => {
  const name = `E2E Club ${testInfo.project.name} ${Date.now()}`;
  await page.goto('/admin/clubs');
  await summary(page, 'Add a club').click();
  await page.getByLabel('Club name').fill(name);
  await page.getByLabel('Billing contact’s name').fill('Jo Treasurer');
  await page.getByLabel('Billing email (invoices go here)').fill('jo@test.picklemypaddle.com');
  await page.getByLabel('Billing address').fill('1 Court St\nNewtown NSW 2042');
  await page.getByRole('button', { name: 'Add club' }).click();
  await expect(page.getByRole('status')).toHaveText('Club added.');
  await expect(page.locator('h1')).toContainText(name);

  await summary(page, 'Record a batch received').click();
  await page.getByLabel(/Number of paddles/).fill('6');
  await page.getByRole('button', { name: 'Record batch' }).click();
  await expect(page.getByRole('status')).toHaveText('Batch recorded.');
  await expect(page.locator('h1 .badge')).toHaveText('Collected');

  await page.getByLabel(/Paddles that can’t be re-gritted/).fill('1');
  await page.getByRole('button', { name: 'Invoice the club' }).click();
  await expect(page.getByRole('status')).toHaveText('Invoiced: the invoice email goes out within a minute. The batch goes back once the club has paid.');
  await expect(page.locator('h1 .badge')).toHaveText('Invoiced');
  await expect(page.locator('li.pending', { hasText: 'Invoice email' })).toBeVisible();

  // 5 re-gritted × A$54, not GST-registered: "Invoice", the club as buyer, due date.
  await page.locator('dl.facts a', { hasText: /^PMP-INV-\d{4}$/ }).click();
  await expect(page.locator('article.doc h1')).toHaveText('Invoice');
  await expect(page.locator('.doc-buyer')).toContainText(name);
  await expect(page.locator('.doc-lines .total')).toContainText('A$270.00');
  await expect(page.locator('.doc-meta')).toContainText('Club batch');
  await expect(page.getByText('No GST has been charged')).toBeVisible();

  // No part payments: A$100 is refused; the full A$270 in cash makes the batch Paid and the invoice says so.
  await page.goBack();
  await summary(page, 'Record a PayID or cash payment').click();
  await page.getByLabel('Amount received (A$)').fill('100');
  await page.getByLabel(/Reference/).fill('TX-E2E-1');
  await page.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText('Part payments aren’t accepted.')).toBeVisible();
  await expect(page.getByText('Unpaid: A$270')).toBeVisible();
  await summary(page, 'Record a PayID or cash payment').click();
  await page.getByLabel('Amount received (A$)').fill('270');
  await page.getByLabel('Cash').check();
  await page.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByRole('status')).toHaveText('Payment recorded: the invoice is paid in full and the batch is Paid.');
  await expect(page.locator('h1 .badge').first()).toHaveText('Paid: to return');
  // The club has paid, so the batch can go back.
  await page.getByRole('button', { name: 'Mark returned' }).click();
  await expect(page.getByRole('status')).toHaveText('Marked returned.');
  await expect(page.locator('h1 .badge').first()).toHaveText('Returned');
  await page.locator('dl.facts a', { hasText: /^PMP-INV-\d{4}$/ }).click();
  await expect(page.locator('article.doc h1')).toHaveText('Invoice: paid');
  await expect(page.locator('.doc-paid')).toContainText('Paid in full by cash');
});

test('a club lead: the enquiry, a meeting date and the pipeline', async ({ page }, testInfo) => {
  const name = `E2E Lead ${testInfo.project.name}`;
  await page.goto('/admin/clubs');
  await expect(page.getByRole('heading', { name: 'Leads and pipeline' })).toBeVisible();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await expect(page.locator('h1')).toContainText(name);
  await expect(page.locator('h1 .badge:not(.test)')).toHaveText('Lead');
  // SCRUM-125: the enquiry is the Change Log's first entry (its words also go to HubSpot), not a section of its own.
  const changeLog = page.getByTestId('change-log');
  await expect(changeLog.getByTestId('change-log-row').first()).toContainText('Lead received');
  await expect(changeLog).toContainText('Keen to talk about re-gripping.');
  await expect(changeLog).toContainText('Weekday evenings');
  await expect(changeLog).not.toContainText('Jo Treasurer');
  await expect(page.getByRole('heading', { name: 'The enquiry' })).toHaveCount(0);

  // One details form: the size and Method saved together, each in the log.
  await openEdit(page);
  await expect(page.getByLabel('Contact’s name', { exact: true })).toHaveValue('Jo Treasurer');
  await page.getByLabel(/^Rough size/).fill('45');
  await page.getByLabel('Method').selectOption('postal');
  await axe(page);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Club details saved.');
  await expect(changeLog.getByTestId('change-log-row').nth(0)).toContainText('Pickup or post method');
  await expect(changeLog.getByTestId('change-log-row').nth(1)).toContainText('{"members":{"from":40,"to":45}}');
  await page.getByTestId('change-log-search').fill('lead received');
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(changeLog.getByTestId('change-log-row')).toHaveCount(1);
  await page.getByRole('link', { name: 'Clear' }).click();

  await page.getByLabel('Meeting date').fill('2026-11-12');
  await page.getByRole('button', { name: 'Save meeting' }).click();
  await expect(page.getByRole('status')).toHaveText('Meeting saved.');
  await expect(page.getByText('Thu 12 Nov 2026', { exact: true })).toBeVisible();
  // The time and length come later, on the same date.
  await page.getByLabel(/^Time/).fill('18:30');
  await page.getByLabel(/^Length in minutes/).fill('60');
  await page.getByRole('button', { name: 'Save meeting' }).click();
  await expect(page.getByText('Thu 12 Nov 2026, 18:30, 60 min')).toBeVisible();

  await page.getByRole('button', { name: 'Move to Meeting arranged' }).click();
  await expect(page.getByRole('status')).toHaveText('Moved along the pipeline.');
  await expect(page.locator('h1 .badge:not(.test)')).toHaveText('Meeting arranged');

  // Active needs billing details first: the move isn't offered from here, only the next stage.
  await page.getByRole('button', { name: 'Move to Agreement sent' }).click();
  await expect(page.locator('h1 .badge:not(.test)')).toHaveText('Agreement sent');
});

test('the club agreement: send it, then record the “I agree” reply and the club becomes Active', async ({ page }, testInfo) => {
  const name = `E2E Agree ${testInfo.project.name}`;
  await page.goto('/admin/clubs');
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await expect(page.locator('h1 .badge:not(.test)')).toHaveText('Meeting arranged');
  // SCRUM-125 UAT: the Agreement section is closed, with where things stand on its line.
  const agreement = page.getByTestId('agreement-section');
  const openAgreement = () => agreement.locator(':scope > summary').click();
  await expect(page.getByTestId('agreement-standing')).toHaveText('not sent yet');
  await expect(page.getByText('Not sent yet.')).toBeHidden();
  // SCRUM-130 UAT: the agreement is inside the Edit section, closed on a plain visit.
  await expect(page.getByTestId('edit-standing')).toHaveText('Agreement not sent yet');
  await openEdit(page);
  await openAgreement();
  await expect(page.getByText('Not sent yet.')).toBeVisible();
  await axe(page);

  await page.getByRole('button', { name: `Send agreement ${AGREEMENT_VERSIONS.at(-1)!.label}` }).click();
  await expect(page.getByRole('status')).toHaveText('The agreement is queued: its email goes out within a minute.');
  await expect(page.locator('h1 .badge:not(.test)')).toHaveText('Agreement sent');
  await expect(page.getByTestId('agreement-standing')).toContainText('waiting for “I agree”');
  await openAgreement();
  await expect(page.getByText('Waiting for “I agree”', { exact: true })).toBeVisible();

  await summary(page, 'Record an “I agree” reply').click();
  await page.getByLabel('Who replied').fill('Jo Treasurer');
  await page.getByLabel(/Note \(optional, only you see it\)/).fill('Replied by email');
  await page.getByRole('button', { name: 'Record acceptance' }).click();
  await expect(page.getByRole('status')).toHaveText('Acceptance recorded: the club is now Active, and its contacts are emailed the club link.');
  await expect(page.locator('h1 .badge:not(.test)')).toHaveText('Active');
  await expect(page.getByTestId('agreement-standing')).toContainText('accepted');
  await openAgreement();
  await expect(page.getByTestId('agreements').getByRole('cell', { name: /Jo Treasurer/ })).toBeVisible();
  // SCRUM-95: the welcome brought the club its private link; it can be sent again or replaced.
  await expect(page.getByRole('heading', { name: 'Club link' })).toBeVisible();
  await expect(page.getByTestId('change-log')).toContainText('Club link welcome');
  // Who replied is in the log (decided 10 Dec 2026); the note isn't.
  await page.getByTestId('change-log-search').fill('agreement accepted');
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByTestId('change-log')).toContainText('"acceptedBy":"Jo Treasurer"');
  await expect(page.getByTestId('change-log')).not.toContainText('Replied by email');
  await openEdit(page); // the search reloaded the page, with the section closed
  await page.getByRole('button', { name: 'Replace club link' }).click();
  await expect(page.getByRole('status')).toContainText('every earlier club link has stopped working');
});

// SCRUM-111: the ☰ menu, and the Clubs list's "All clubs" box and "Send latest agreement".
test('the ☰ menu opens to every section; "All clubs" ticks and clears the clubs; only ticked clubs are sent the agreement', async ({ page }, testInfo) => {
  await page.goto('/admin/orders');
  const menu = page.locator('header.bar details.menu');
  await expect(menu.getByRole('link', { name: 'Clubs' })).toBeHidden();
  await summary(page, '☰ Menu').click();
  for (const label of ['Orders', 'Open batches', 'Clubs', 'Discount codes', 'Documents', 'Ledger', 'Retention']) {
    await expect(menu.getByRole('link', { name: label, exact: true })).toBeVisible();
  }
  await menu.getByRole('link', { name: 'Clubs', exact: true }).click();
  await expect(page.locator('h1')).toHaveText('Clubs');

  // A fresh Active club of this run, so there is something to tick.
  const name = `E2E Bulk ${testInfo.project.name} ${Date.now()}`;
  await summary(page, 'Add a club').click();
  await page.getByLabel('Club name').fill(name);
  await page.getByLabel('Billing contact’s name').fill('Jo Treasurer');
  await page.getByLabel('Billing email (invoices go here)').fill('jo@test.picklemypaddle.com');
  await page.getByLabel('Billing address').fill('1 Court St\nNewtown NSW 2042');
  await page.getByRole('button', { name: 'Add club' }).click();
  await page.goto('/admin/clubs');

  const all = page.getByTestId('all-clubs');
  const boxes = page.getByTestId('club-tick');
  const mine = page.getByRole('checkbox', { name: `Send the agreement to ${name}` });
  await expect(all).not.toBeChecked();
  expect(await boxes.evaluateAll((els) => els.filter((e) => (e as HTMLInputElement).checked).length)).toBe(0);
  await all.check();
  expect(await boxes.evaluateAll((els) => els.every((e) => (e as HTMLInputElement).checked))).toBe(true);
  await mine.uncheck();
  await expect(all).not.toBeChecked();
  expect(await all.evaluate((e) => (e as HTMLInputElement).indeterminate)).toBe((await boxes.count()) > 1);
  // A fresh load starts with nothing ticked.
  await page.reload();
  await expect(all).not.toBeChecked();
  expect(await boxes.evaluateAll((els) => els.filter((e) => (e as HTMLInputElement).checked).length)).toBe(0);

  await mine.check();
  await page.getByTestId('send-agreements').click();
  await expect(page.getByRole('status')).toContainText('is queued to 1 club');
  // It stays Active, and now shows the version sent with no reply yet.
  const row = page.locator('tr', { has: page.getByRole('link', { name }) });
  await expect(row).toContainText('Active');
  await expect(row).toContainText('no reply yet');
  await expect(row.getByTestId('club-tick')).toBeVisible(); // not accepted yet, so it can be sent again
});

// SCRUM-114: the "Email me my club link" counters sit behind one line; Close (admin.js) shuts them again.
test('the club link counters open from one line and close with the Close button', async ({ page }) => {
  await page.goto('/admin/clubs');
  const table = page.getByTestId('link-requests');
  await expect(table).toBeHidden();
  await page.locator('summary', { hasText: 'Email me my club link' }).click();
  await expect(table).toBeVisible();
  await page.getByTestId('link-requests-toggle').getByRole('button', { name: 'Close' }).click();
  await expect(table).toBeHidden();
});

// SCRUM-96: a club's pickup request, answered from the Pickups page on a desktop and a phone.
// SCRUM-124: the Documents page: the shared table pattern, a search, sorting, Rows and a second page.
test('the Documents table: sort, search, kinds, dates, Rows and a second page', async ({ page }) => {
  await page.goto('/admin/documents');
  await expect(page.getByRole('heading', { name: 'Receipts, invoices and credit notes' })).toBeVisible();
  await expect(page.getByTestId('documents-scroll')).toBeVisible();
  await expect(page.getByText(/Page 1 of [2-9] ·/)).toBeVisible();
  await expect(page.getByTestId('document-row')).toHaveCount(25);
  await axe(page);

  // Second page, by its link, then Rows (which starts again at page 1).
  await page.getByRole('link', { name: 'Next' }).click();
  await expect(page.getByText(/Page 2 of [2-9] ·/)).toBeVisible();
  await page.getByTestId('documents-rows').selectOption('100');
  await page.getByTestId('documents-rows').locator('xpath=ancestor::form').getByRole('button', { name: 'Show' }).click();
  await expect(page.getByText(/Page 1 of 1 ·/)).toBeVisible();
  await expect(page.getByTestId('documents-rows')).toHaveValue('100');

  // Sort by Number: a second click reverses it.
  await page.getByRole('link', { name: 'Number' }).click();
  await expect(page.locator('th[aria-sort="ascending"]')).toContainText('Number');
  const first = (await page.getByTestId('document-row').first().locator('a').first().textContent())!.trim();
  await page.getByRole('link', { name: /^Number/ }).click();
  await expect(page.locator('th[aria-sort="descending"]')).toContainText('Number');
  expect((await page.getByTestId('document-row').first().locator('a').first().textContent())!.trim()).not.toBe(first);

  // Search by buyer, case ignored; unticking Invoices leaves nothing; a date after them all leaves nothing.
  await page.getByTestId('document-search').fill('e2e buyer 7');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByTestId('document-row')).toHaveCount(1);
  await expect(page.getByTestId('document-row')).toContainText('PMP-INV-8007');
  await page.getByTestId('kind-invoice').uncheck();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByTestId('no-match')).toBeVisible();
  await page.getByTestId('kind-invoice').check();
  await page.getByTestId('document-search').fill('');
  await page.getByTestId('document-from').fill('2099-01-01');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByTestId('no-match')).toBeVisible();
  await axe(page);

  // The page itself never scrolls sideways: the table's box does.
  await page.goto('/admin/documents?size=100');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

// SCRUM-130: a changed contact email offers to Replace the club link; Replace says when it happened.
test('a changed billing email offers to replace the club link, and Replace is dated', async ({ page }, testInfo) => {
  await page.goto('/admin/clubs');
  await page.getByRole('link', { name: `E2E Link ${testInfo.project.name}` }).click();
  await expect(page.getByTestId('link-dates')).toContainText('Last replaced: never');
  await expect(page.getByTestId('replace-prompt')).toHaveCount(0);
  await expect(page.getByTestId('edit-standing')).toContainText('club link last sent');

  await openEdit(page);
  // The details form keeps its layout inside the section: a grid, bordered fieldsets with bold legends.
  const details = page.getByTestId('club-details');
  await expect(details).toHaveCSS('display', 'grid');
  await expect(details.locator('fieldset').first()).toHaveCSS('border-top-width', '1px');
  await expect(details.locator('legend').first()).toHaveCSS('font-weight', '600');
  await expect(page.getByTestId('agreement-section').locator(':scope > summary h3')).toHaveCSS('display', 'inline');
  await page.getByLabel('Billing email (invoices go here)').fill(`pat-${testInfo.project.name}@example.com`);
  await page.getByTestId('club-details').getByRole('button', { name: 'Save' }).click();
  // SCRUM-130 UAT: the page lands on the prompt, right under Save, on screen without scrolling.
  const prompt = page.getByTestId('replace-prompt');
  await expect(prompt).toContainText('A contact’s email changed');
  await expect(prompt).toBeInViewport({ ratio: 1 });
  // SCRUM-130 UAT (11 Dec): once shown, the action's result leaves the address, so a refresh is a plain visit.
  await expect(page).toHaveURL(/\/admin\/clubs\/[0-9a-f-]+#replace-prompt$/);
  const save = await page.getByTestId('details-save').boundingBox();
  const box = await prompt.boundingBox();
  expect(box!.y).toBeGreaterThan(save!.y);
  expect(box!.y - (save!.y + save!.height)).toBeLessThan(80);
  await expect(page.getByRole('status').first()).toHaveText('Club details saved.');
  await axe(page);
  await prompt.getByRole('button', { name: 'Replace club link' }).click();
  await expect(page.getByRole('status').first()).toContainText('Replaced: every earlier club link');
  await expect(page.getByTestId('replace-prompt')).toHaveCount(0);
  await expect(page.getByTestId('link-dates')).not.toContainText('Last replaced: never');
  await axe(page);
  // After Replace the section is open; a refresh closes it and shows no message again.
  await expect(page.getByTestId('edit-section')).toHaveJSProperty('open', true);
  await page.reload();
  await expect(page.getByTestId('edit-section')).toHaveJSProperty('open', false);
  await expect(page.getByRole('status').filter({ hasText: 'Replaced:' })).toHaveCount(0);
  // Agreement paging keeps its address (and so stays open on a refresh).
  await page.goto(page.url().replace(/#.*$/, '') + '?ap=1#agreement');
  await expect(page).toHaveURL(/\?ap=1#agreement$/);
  await expect(page.getByTestId('edit-section')).toHaveJSProperty('open', true);
});

test('accepts a pickup request from the Pickups page', async ({ page }, testInfo) => {
  const reference = testInfo.project.name === 'phone' ? 'PMPR-PHANE' : 'PMPR-DESKT';
  await page.goto('/admin');
  await summary(page, '☰ Menu').click();
  await page.getByRole('link', { name: 'Pickups' }).click();
  await expect(page.getByRole('heading', { name: 'To answer' })).toBeVisible();
  await page.getByRole('link', { name: reference }).click();
  await expect(page.locator('h1')).toContainText(reference);
  await expect(page.locator('h1 .badge')).toHaveText('To answer');
  await page.getByLabel(/Time window/).fill('9:00 to 10:30');
  await page.getByRole('button', { name: 'Accept and email the club' }).click();
  await expect(page.getByRole('status')).toHaveText('Accepted: the club’s contacts are emailed within a minute.');
  await expect(page.locator('h1 .badge')).toHaveText('Confirmed');
  await expect(page.getByTestId('confirmed-for')).toContainText('9:00 to 10:30');
  await summary(page, 'Cancel this pickup').click();
  await expect(page.getByRole('button', { name: 'Cancel and email the club' })).toBeVisible();
  // At the visit: the count with the club makes the batch, and the request is Picked up.
  await page.getByLabel(/Paddles counted with the club/).fill('11');
  await page.getByRole('button', { name: 'Record the batch' }).click();
  await expect(page.getByRole('status')).toHaveText('Batch recorded.');
  await expect(page.locator('h1 .badge').first()).toHaveText('Collected');
  await page.goto(`/admin/pickups/${reference}`);
  await expect(page.locator('h1 .badge')).toHaveText('Picked up');
});

// SCRUM-116 and SCRUM-101: a write-off from the batch page, then a payment, a refund by hand, and the dispute on the club's page.
test('writes off part of a club invoice, then records a payment and a refund', async ({ page }, testInfo) => {
  const name = `E2E Dispute ${testInfo.project.name} ${Date.now()}`;
  await page.goto('/admin/clubs');
  await summary(page, 'Add a club').click();
  await page.getByLabel('Club name').fill(name);
  await page.getByLabel('Billing contact’s name').fill('Jo Treasurer');
  await page.getByLabel('Billing email (invoices go here)').fill('jo@test.picklemypaddle.com');
  await page.getByLabel('Billing address').fill('1 Court St\nNewtown NSW 2042');
  await page.getByRole('button', { name: 'Add club' }).click();
  await summary(page, 'Record a batch received').click();
  await page.getByLabel(/Number of paddles/).fill('2');
  await page.getByRole('button', { name: 'Record batch' }).click();
  await page.getByRole('button', { name: 'Invoice the club' }).click();
  await expect(page.locator('h1 .badge')).toHaveText('Invoiced');

  // A$108: write A$20 off the re-grit line, with a reason.
  await summary(page, 'Write off part of the invoice').click();
  await page.getByLabel(/Write off from: Paddle re-grit/).fill('20');
  await page.getByLabel(/^Reason/).fill('Slow turnaround, agreed A$20 off');
  await page.getByRole('button', { name: 'Write off and issue the note' }).click();
  await expect(page.getByRole('status')).toHaveText('Written off: the adjustment note is issued and emailed to the club. The balance below counts it.');
  await expect(page.getByTestId('write-offs')).toContainText('Slow turnaround, agreed A$20 off');
  await expect(page.getByTestId('balance')).toContainText('Unpaid: A$88');
  await expect(page.locator('li.pending', { hasText: 'Adjustment note email' })).toBeVisible();

  // The rest by PayID, then A$5 paid back: owing again, back to Invoiced.
  await summary(page, 'Record a PayID or cash payment').click();
  await page.getByLabel('Amount received (A$)').fill('88');
  await page.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.locator('h1 .badge').first()).toHaveText('Paid: to return');
  await summary(page, 'Record PayID or cash paid back to the club').click();
  await page.getByLabel('Amount paid back (A$)').fill('5');
  await page.getByRole('button', { name: 'Record refund' }).click();
  await expect(page.getByRole('status')).toHaveText('Refund recorded. The balance below now counts it.');
  await expect(page.getByTestId('balance')).toContainText('Owing after a refund: A$5');
  await expect(page.locator('h1 .badge').first()).toHaveText('Invoiced');

  // SCRUM-116 UAT: owing only because of the refund, so the page asks. A concession: write the A$5 off,
  // with the form already filled in; the balance is settled.
  await expect(page.getByTestId('refund-question')).toContainText('A$5 is owing because money was paid back to the club.');
  await page.getByTestId('write-off-refund').click();
  await expect(page.getByLabel(/Write off from: Paddle re-grit/)).toHaveValue('5.00');
  await page.getByLabel(/^Reason/).fill('The A$5 refund was goodwill');
  await page.getByRole('button', { name: 'Write off and issue the note' }).click();
  await expect(page.getByTestId('balance')).toContainText('Paid in full.');
  await expect(page.getByTestId('refund-question')).toHaveCount(0);

  // The Clubs list marks the club; its page lists the disputed invoice with the reason.
  await page.goto('/admin/clubs');
  const row = page.locator('tr', { has: page.getByRole('link', { name }) });
  await expect(row.getByTestId('disputed-mark')).toBeVisible();
  await row.getByRole('link', { name }).click();
  await expect(page.getByRole('heading', { name: 'Disputed invoices' })).toBeVisible();
  // SCRUM-125: one row per invoice: original, written off, charged; the notes and reasons open from it.
  const disputedRow = page.getByTestId('disputed-invoice');
  await expect(disputedRow).toContainText('A$108');
  await expect(disputedRow).toContainText('A$83');
  await expect(disputedRow.getByText('The A$5 refund was goodwill')).toBeHidden();
  await disputedRow.locator('summary', { hasText: '2 write-offs' }).click();
  await expect(disputedRow.getByText('The A$5 refund was goodwill')).toBeVisible();
  // The batch row: what was invoiced, written off, charged and paid, and a link to the dispute.
  const batchRow = page.getByTestId('batch-rows').locator('tbody tr').first();
  await expect(batchRow).toContainText('A$108');
  await expect(batchRow).toContainText('A$25');
  await expect(batchRow).toContainText('A$83');
  await batchRow.getByRole('link', { name: 'Disputed' }).click();
  await expect(page).toHaveURL(/\?inv=PMP-INV-\d+#disputed-PMP-INV-\d+$/);
  // The Disputed link opens the invoice's row, on whichever page of the table it is.
  await expect(page.getByTestId('disputed-invoice').getByText('Slow turnaround, agreed A$20 off')).toBeVisible();
  // The tables scroll in their own boxes, so the page itself never scrolls sideways, even on a phone.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  for (const box of ['batches-scroll', 'disputed-scroll', 'log-scroll']) {
    await expect(page.getByTestId(box)).toHaveCSS('overflow', 'auto');
  }
  await page.getByTestId('log-rows').selectOption('10');
  await page.getByTestId('log-rows').locator('xpath=ancestor::form').getByRole('button', { name: 'Show' }).click();
  await expect(page).toHaveURL(/ln=10#change-log$/);
  await axe(page);
});

// SCRUM-121: Documentation in the ☰ menu → a guide → a page, with its images, on a desktop and a phone-sized screen.
test('the ☰ menu opens Documentation: guides, pages and images load, and nothing scrolls sideways', async ({ page }) => {
  await page.goto('/admin/orders');
  await summary(page, '☰ Menu').click();
  await page.locator('header.bar details.menu').getByRole('link', { name: 'Documentation', exact: true }).click();
  await expect(page.locator('h1')).toHaveText('Documentation');
  await expect(page.getByTestId('guide-customer-guide')).toContainText('Customers see this too');
  await expect(page.getByTestId('guide-admin-handbook')).toContainText('Admin only');

  await page.getByTestId('guide-admin-handbook').getByRole('link', { name: 'A direct order, start to finish' }).click();
  await expect(page.getByTestId('doc-page').locator('h1')).toHaveText('A direct order, start to finish');
  // Its pictures load through the admin's own route.
  const img = page.getByTestId('doc-page').locator('img').first();
  await img.scrollIntoViewIfNeeded();
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  // A link into another page's heading lands on that heading.
  await page.getByRole('link', { name: 'Payment problems' }).first().click();
  await expect(page).toHaveURL(/\/admin\/docs\/admin-handbook\/troubleshooting#a-payment-wasnt-applied$/);
  await expect(page.locator('#a-payment-wasnt-applied')).toBeVisible();
  // Wide tables scroll inside themselves, not the page (phone-sized screens).
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

// SCRUM-86: the ledger for the accountant.
test('the ledger: add an expense, check against Stripe, download the files, reverse it', async ({ page }, testInfo) => {
  const supplier = `E2E Grit ${testInfo.project.name}`;
  await page.goto('/admin/orders');
  await page.getByText('☰ Menu').click();
  await page.getByRole('link', { name: 'Ledger', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ledger', level: 1 })).toBeVisible();
  await page.getByText('Add an expense').click();
  await page.getByLabel('Supplier', { exact: true }).fill(supplier);
  await page.getByLabel('Category').selectOption('Packaging');
  await page.getByLabel('Amount paid, A$').fill('24.50');
  await page.getByLabel('Tax invoice or receipt kept').check();
  await axe(page);
  await page.getByRole('button', { name: 'Add expense' }).click();
  await expect(page.getByRole('status')).toContainText('Expense added.');
  await expect(page.getByTestId('ledger')).toContainText(supplier);
  await expect(page.getByTestId('ledger-totals')).toContainText('Packaging');
  await axe(page);
  // The wide tables scroll in their boxes; the page doesn't.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

  await page.getByRole('button', { name: 'Check against Stripe' }).click();
  await expect(page.getByRole('heading', { name: 'Transfers to the bank' })).toBeVisible();

  for (const name of ['ledger', 'summary']) {
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: new RegExp(`^${name}-FY\\d{4}-\\d{2}\\.csv$`) }).click();
    expect((await download).suggestedFilename()).toMatch(new RegExp(`^${name}-FY`));
  }

  await page.getByRole('row', { name: new RegExp(supplier) }).getByRole('link').click();
  await page.getByText('Reverse this entry').click();
  await page.getByLabel('Reason').fill('Entered twice');
  await axe(page);
  await page.getByRole('button', { name: /^Reverse entry/ }).click();
  await expect(page.getByRole('status')).toContainText('Entry reversed.');
  await expect(page.getByRole('definition').filter({ hasText: 'Entered twice' })).toBeVisible();
});
