/**
 * SCRUM-125 (decided 10 Dec 2026): the admin club page reworked. The sections' order, one details
 * form, the paged and scrolling Batches and Disputed invoices tables, the Club Change Log (migration
 * 33, its backfill, and never a name, email address or phone number), and the enquiry's words in HubSpot.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { recordAcceptance, sendAgreement } from '../src/clubs/agreements.js';
import { clubChangeLog, detailsLine, matchesLogSearch, type ChangeEntry } from '../src/clubs/change-log.js';
import { createBatch, createClub, findClub, setClubActive } from '../src/clubs/clubs.js';
import { saveClubDetails, validateClubDetails } from '../src/clubs/details.js';
import { createLead, moveClub, setFulfilmentOverride, setMeeting, validateLead } from '../src/clubs/leads.js';
import { requestClubLink, sendClubLink } from '../src/clubs/link.js';
import { mapClub } from '../src/crm/crm.js';
import { COMPANY_PROPERTIES } from '../src/crm/hubspot.js';
import { LATEST_VERSION, migrate, MIGRATIONS } from '../src/db/migrations.js';
import { clubPage, DEFAULT_PER_PAGE, parseClubPageQuery } from '../src/admin/club-pages.js';
import type { DisputedInvoice } from '../src/clubs/write-offs.js';
import type { Db } from '../src/db/db.js';
import { makeAdmin, postClubDetails } from './helpers/admin.js';
import { makeApp, type TestApp } from './helpers/app.js';
import { emptyDb } from './helpers/db.js';

let t: TestApp;
let extra: Db | undefined;
afterEach(async () => {
  await t?.close();
  await extra?.close();
  extra = undefined;
});

const GUARD = { isProduction: false, allowList: ['attila@test.picklemypaddle.com'] };
const CONTACT = { name: 'Jo Treasurer', email: 'attila+club1@test.picklemypaddle.com', phone: '0412 345 678' };
const tick = () => (t.clock.now = new Date(t.clock.now.getTime() + 60_000));

async function lead(over: { message?: string } = {}) {
  t = await makeApp();
  t.clock.now = new Date('2026-12-10T01:00:00Z');
  const v = validateLead(
    { clubName: 'Inner West PC', suburb: 'Newtown', postcode: '2042', contactName: CONTACT.name, contactEmail: CONTACT.email, contactPhone: CONTACT.phone, memberCount: '40',
      message: over.message ?? 'We have six courts.\nTuesdays are busy.', preferredTimes: 'Weeknights after 6' },
    GUARD,
  );
  if (!v.ok) throw new Error('bad fixture');
  return (await createLead(t.db, v.input, { isProduction: false, now: t.clock.now })).clubId;
}

/** A customer made in admin, Active, with `batches` batches. */
async function customer(batches = 0) {
  t = await makeApp();
  t.clock.now = new Date('2026-12-10T01:00:00Z');
  const c = await createClub(t.db, { name: 'Calm PC', billingName: 'Sam Payer', billingEmail: 'sam@test.picklemypaddle.com', billingAddress: '1 Court St, Gosford NSW 2250', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  for (let i = 0; i < batches; i++) {
    await createBatch(t.db, { clubId: c.id, collectedOn: `2026-11-${String(i + 1).padStart(2, '0')}`, paddleCount: i + 1, notes: null, now: t.clock.now });
  }
  return c;
}

const page = async (id: string, query = '') => (await (await makeAdmin(t)).get(`/admin/clubs/${id}${query}`)).text();
const log = (id: string) => clubChangeLog(t.db, id);
const h2s = (html: string) => [...html.matchAll(/<h2[^>]*>([^<]+)</g)].map((m) => m[1]!.trim());
const h3s = (html: string) => [...html.matchAll(/<h3[^>]*>([^<]+)</g)].map((m) => m[1]!.trim());
/** The Edit section's own markup (SCRUM-130 UAT); a nested <details> closes before it does. */
function edit(html: string): string {
  const start = html.indexOf('data-testid="edit-section"');
  expect(start).toBeGreaterThan(-1);
  let depth = 1;
  const re = /<details\b|<\/details>/g;
  re.lastIndex = start;
  for (let m; (m = re.exec(html)); ) if ((depth += m[0] === '</details>' ? -1 : 1) === 0) return html.slice(start, m.index);
  throw new Error('the Edit section never closes');
}

describe('AC1: the order of the page', () => {
  it('an Active club: the Edit section (details, link, agreement, Make inactive), pickups, record a batch, batches, log', async () => {
    const c = await customer(1);
    const html = await page(c.id);
    const at = (s: string) => {
      const i = html.indexOf(s);
      expect(i, s).toBeGreaterThan(-1);
      return i;
    };
    const order = [
      at('<summary><h2>Edit the club’s details</h2>'), at('<h3 id="club-link">Club link</h3>'), at('>Make inactive</button>'), at('<h2>Pickup requests</h2>'),
      at('<summary>Record a batch received</summary>'), at('<h2 id="batches">Batches</h2>'), at('<h2 id="change-log">Club Change Log</h2>'),
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).not.toContain('<h2>Pipeline</h2>');
    // Make inactive, the link and the agreement are inside the section; the pickups and batches aren't.
    const inside = edit(html);
    for (const s of ['data-testid="club-details"', '<h3 id="club-link">', 'data-testid="agreement-section"', '>Make inactive</button>']) expect(inside, s).toContain(s);
    for (const s of ['<h2>Pickup requests</h2>', 'Record a batch received', '<h2 id="batches">']) expect(inside, s).not.toContain(s);
    expect(html.split('>Make inactive</button>')).toHaveLength(2);
    expect(html.split('action="/admin/clubs/' + c.id + '/link/send"')).toHaveLength(2);
  });

  it('the Pipeline is first, and only while the club is Lead, Meeting arranged or Agreement sent', async () => {
    const id = await lead();
    let html = await page(id);
    expect(h2s(html)[0]).toBe('Pipeline');
    expect(html.indexOf('<h2>Pipeline</h2>')).toBeLessThan(html.indexOf('<summary><h2>Edit the club’s details'));
    await moveClub(t.db, id, 'inactive', t.clock.now);
    html = await page(id);
    expect(html).not.toContain('<h2>Pipeline</h2>');
    expect(html).toContain('>Reopen as a lead</button>'); // the way back for a lead that went quiet
  });

  it('the agreement is in the Edit section, after the club link (SCRUM-130 UAT); the batches and log stay outside it', async () => {
    const id = await lead();
    await moveClub(t.db, id, 'meeting', t.clock.now);
    await sendAgreement(t.db, { clubId: id, isProduction: false, now: t.clock.now });
    const html = await page(id);
    expect(h2s(html)).not.toContain('Agreement');
    expect(h3s(edit(html))).toEqual(['Agreement']); // not Active: no club link yet, and no Make inactive
    const active = await customer(1);
    await sendAgreement(t.db, { clubId: active.id, isProduction: false, now: t.clock.now });
    const activeHtml = await page(active.id);
    expect(h3s(edit(activeHtml))).toEqual(['Club link', 'Agreement', 'Active or inactive']);
    expect(h2s(activeHtml).filter((h) => ['Edit the club’s details', 'Batches', 'Club Change Log'].includes(h))).toEqual(['Edit the club’s details', 'Batches', 'Club Change Log']);
  });
});

describe('AC2: one details form', () => {
  it('holds the contact, venue, size and Method, with one Save; the old sections are gone', async () => {
    const id = await lead();
    const html = await page(id);
    const form = html.slice(html.indexOf('data-testid="club-details"'), html.indexOf('</form>', html.indexOf('data-testid="club-details"')));
    for (const name of ['name', 'billingName', 'billingEmail', 'billingAddress', 'abn', 'contactName', 'contactEmail', 'contactPhone', 'suburb', 'postcode', 'memberCount', 'fulfilment', 'notes']) {
      expect(form, name).toContain(`name="${name}"`);
    }
    expect(form.match(/<button/g)).toHaveLength(1);
    expect(form).toContain('<strong>Post</strong> (from the service area)');
    for (const gone of ['<h2>The enquiry</h2>', '<h2>Pickup or post</h2>', '<h3>Venue</h3>', 'Link history', 'action="/admin/clubs/' + id + '/venue"', 'action="/admin/clubs/' + id + '/fulfilment"']) {
      expect(html).not.toContain(gone);
    }
    // The lead's own words aren't on the page itself, only in the log's "Lead received" entry.
    expect(html).toContain('We have six courts.\\nTuesdays are busy.');
    expect(html).not.toContain('<dd>We have six courts.');
    // The old routes are gone.
    const admin = await makeAdmin(t);
    expect((await admin.post(`/admin/clubs/${id}/venue`, { suburb: 'Hornsby', postcode: '2077' })).status).toBe(404);
    expect((await admin.post(`/admin/clubs/${id}/fulfilment`, { fulfilment: 'postal' })).status).toBe(404);
  });

  it('saves everything together: a lead needs no billing, the venue works out the default again, Method is the override', async () => {
    const id = await lead();
    const admin = await makeAdmin(t);
    const r = await postClubDetails(admin, t.db, id, { suburb: 'Gosford', postcode: '2250', memberCount: '55', fulfilment: 'local', contactPhone: '' });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe(`/admin/clubs/${id}?done=club_saved_override`);
    expect(await findClub(t.db, id)).toMatchObject({
      suburb: 'Gosford', venuePostcode: '2250', fulfilmentDefault: 'postal', fulfilmentOverride: 'local', memberCount: 55, contactPhone: null, billingName: null, status: 'lead',
    });
  });

  it('a customer must keep its billing details; a lead gives all three or none; bad values come back with what was typed', async () => {
    const c = await customer();
    const admin = await makeAdmin(t);
    const bad = await postClubDetails(admin, t.db, c.id, { billingName: '', billingEmail: '', billingAddress: '', suburb: 'Typed Suburb' });
    expect(bad.status).toBe(400);
    const body = await bad.text();
    expect(body).toContain('Give the billing contact’s name');
    expect(body).toContain('value="Typed Suburb"');
    expect(body).toMatch(/<details class="section" id="details" open data-testid="edit-section">/);
    expect(() => validateClubDetails({ name: 'X', billingName: 'Jo' }, 'lead', GUARD)).toThrow(/billing email/);
    expect(validateClubDetails({ name: 'X', contactEmail: CONTACT.email }, 'lead', GUARD).billing).toBeNull();
    expect(() => validateClubDetails({ name: 'X' }, 'lead', GUARD)).toThrow(/contact’s email, or the billing details/);
    for (const [change, message] of [
      [{ postcode: '2250' }, /venue suburb/],
      [{ suburb: 'Gosford', postcode: '22' }, /4 digits/],
      [{ memberCount: 'lots' }, /Rough size/],
      [{ contactEmail: 'nope' }, /valid contact email/],
      [{ contactEmail: 'someone@gmail.com' }, /isn’t production/],
      [{ contactPhone: 'call me' }, /phone number/],
      [{ fulfilment: 'courier' }, /Choose local pickup/],
    ] as const) {
      expect(() => validateClubDetails({ name: 'X', contactEmail: CONTACT.email, ...change }, 'lead', GUARD), JSON.stringify(change)).toThrow(message);
    }
  });
});

describe('review of SCRUM-125: editing the contact never changes what a club is', () => {
  it('a club from the enquiry form still needs its "I agree" to be Active, even with its contact email cleared', async () => {
    const id = await lead();
    const admin = await makeAdmin(t);
    const billing = { billingName: 'Pat Payer', billingEmail: 'jo@test.picklemypaddle.com', billingAddress: '1 Court St' };
    expect((await postClubDetails(admin, t.db, id, { ...billing, contactName: '', contactEmail: '', contactPhone: '' })).status).toBe(303);
    expect(await findClub(t.db, id)).toMatchObject({ contactEmail: null, billingEmail: 'jo@test.picklemypaddle.com' });
    await moveClub(t.db, id, 'inactive', t.clock.now);
    expect(await setClubActive(t.db, id, true, t.clock.now)).toBe(false);
    await expect(moveClub(t.db, id, 'active', t.clock.now)).rejects.toMatchObject({ code: 'agreement_needed' });
  });

  it('a club made in admin can still be reactivated after a contact email is added', async () => {
    const c = await customer();
    const admin = await makeAdmin(t, { emailAllowList: ['sam@test.picklemypaddle.com', 'jo@test.picklemypaddle.com'] });
    expect((await postClubDetails(admin, t.db, c.id, { contactEmail: 'jo@test.picklemypaddle.com' })).status).toBe(303);
    expect(await setClubActive(t.db, c.id, false, t.clock.now)).toBe(true);
    expect(await setClubActive(t.db, c.id, true, t.clock.now)).toBe(true);
  });

  it('a lead keeps an email address: its contact email can\'t be cleared while it has no billing details', async () => {
    const id = await lead();
    const r = await postClubDetails(await makeAdmin(t), t.db, id, { contactEmail: '' });
    expect(r.status).toBe(400);
    expect(await r.text()).toContain('Give the contact’s email, or the billing details');
    expect((await findClub(t.db, id))!.contactEmail).toBe(CONTACT.email);
  });

  it('a new search starts at the log\'s first page, keeping the other tables\' choices', async () => {
    const c = await customer(1);
    const html = await page(c.id, '?lp=2&bn=3');
    const form = html.slice(html.indexOf('role="search"'), html.indexOf('</form>', html.indexOf('role="search"')));
    expect(form).toContain('<input type="hidden" name="bn" value="3">');
    expect(form).not.toContain('name="lp"');
  });
});

describe('AC3 and AC4: the Batches and Disputed invoices tables', () => {
  it('Batches: 10 a page by default, a choice of 3, 10, 25, 50 or 100, pages as links, in a box that scrolls', async () => {
    const c = await customer(12);
    let html = await page(c.id);
    const rows = (s: string) => s.slice(s.indexOf('data-testid="batch-rows"'), s.indexOf('</table>', s.indexOf('data-testid="batch-rows"'))).split('<tr>').length - 2;
    expect(rows(html)).toBe(10);
    expect(html).toContain('<div class="scroll" role="region" aria-label="Batches" tabindex="0" data-testid="batches-scroll">');
    expect(html).toContain('Page 1 of 2 · 12 rows');
    expect(html).toContain(`<a href="/admin/clubs/${c.id}?bp=2#batches">Next</a>`);
    expect(html).toMatch(/<select name="bn" aria-label="Batches: rows per page" data-testid="batches-rows"><option value="3">3<\/option><option value="10" selected>10<\/option><option value="25">25<\/option><option value="50">50<\/option><option value="100">100<\/option><\/select>/);
    expect(rows(await page(c.id, '?bp=2'))).toBe(2);
    html = await page(c.id, '?bn=3&bp=4&ln=10&lq=Club');
    expect(rows(html)).toBe(3);
    expect(html).toContain('Page 4 of 4');
    // Changing one table's rows keeps the others' choices.
    expect(html).toMatch(/action="\/admin\/clubs\/[^"]+#batches"><input type="hidden" name="ln" value="10"><input type="hidden" name="lq" value="Club">/);
    // The shared pager (SCRUM-124): the foot, the labelled nav, Previous/Next links that carry this table's parameter names.
    expect(html).toContain('<div class="table-foot">\n<nav class="pager" aria-label="Batches: pages"><p class="small">Page 4 of 4 · 12 rows</p>');
    expect(html).toContain(`<li><a href="/admin/clubs/${c.id}?bp=3&amp;bn=3&amp;ln=10&amp;lq=Club#batches">Previous</a></li>`);
    expect(html).toContain('<li><span aria-current="page">4</span></li>');
    expect(html).not.toContain('>Next</a></li></ul></nav>\n<form class="list-options" method="get" action="/admin/clubs/' + c.id + '#batches">'); // last page: no Next
    expect(rows(await page(c.id, '?bn=7&bp=x'))).toBe(10); // not a choice: the default
    expect(rows(await page(c.id, '?bp=99'))).toBe(2); // past the end: the last page
  });

  it('parses the query defensively: defaults 10, 3 and 3', () => {
    const q = parseClubPageQuery(() => undefined);
    expect(q.per).toEqual(DEFAULT_PER_PAGE);
    expect(DEFAULT_PER_PAGE).toEqual({ batches: 10, agreement: 3, disputed: 3, log: 3 });
    expect(parseClubPageQuery((n) => ({ inv: 'PMP-INV-0042', lq: '  x  ', dn: '25' })[n]!)).toMatchObject({ invoice: 'PMP-INV-0042', search: 'x', per: { disputed: 25 } });
    expect(parseClubPageQuery((n) => ({ inv: '<script>' })[n]!).invoice).toBeNull();
  });
});

describe('AC4: the Disputed invoices table', () => {
  it('Disputed invoices: 3 a page; a Disputed link (?inv=) shows the page its invoice is on, with that row opened', async () => {
    const c = await customer();
    const disputed: DisputedInvoice[] = [1, 2, 3, 4, 5].map((n) => ({
      invoiceNumber: `PMP-INV-000${n}`, invoiceId: String(n), batchReference: `PMPB-AAAA${n}`, issuedOn: '2026-12-01', originalCents: 10800, writtenOffCents: 2000, chargedCents: 8800,
      writeOffs: [{ lineIndex: 0, lineDescription: 'Paddle re-grit', lineAmountCents: 10800, amountCents: 2000, reason: `Reason ${n}`, noteNumber: `PMP-CN-000${n}`, issuedOn: '2026-12-02', recordedBy: 'attila@test' }],
    }));
    const render = (query: Record<string, string>) =>
      clubPage({ admin: { login: 'a', name: null, csrf: 'x' }, isProduction: false, now: t.clock.now }, c, {
        batches: [], today: '2026-12-10', agreements: [], live: null, pickups: [], disputed, log: [], link: { working: false, lastSent: null, lastReplaced: null }, query: parseClubPageQuery((k) => query[k]),
      });
    const shown = (html: string) => [...html.matchAll(/<tr id="disputed-(PMP-INV-\d+)"/g)].map((m) => m[1]);
    const opened = (html: string) => [...html.matchAll(/<tr id="disputed-(PMP-INV-\d+)"[^]*?<details( open)?>/g)].filter((m) => m[2]).map((m) => m[1]);
    expect(shown(render({}))).toEqual(['PMP-INV-0001', 'PMP-INV-0002', 'PMP-INV-0003']);
    expect(opened(render({}))).toEqual([]);
    const linked = render({ inv: 'PMP-INV-0005' });
    expect(shown(linked)).toEqual(['PMP-INV-0004', 'PMP-INV-0005']);
    expect(opened(linked)).toEqual(['PMP-INV-0005']);
    expect(linked).toContain('Page 2 of 2 · 5 rows');
    expect(shown(render({ inv: 'PMP-INV-0002', dn: '10' }))).toHaveLength(5);
    expect(shown(render({ inv: 'PMP-INV-0009' }))).toEqual(['PMP-INV-0001', 'PMP-INV-0002', 'PMP-INV-0003']); // not this club's: the first page
  });
});

describe('SCRUM-125 UAT: the Agreement section', () => {
  it('is closed by default with where things stand on its line; a paged table (3 a page) that stays open while paged', async () => {
    const c = await customer();
    const agreements = [1, 2, 3, 4].map((n) => ({
      id: String(n), version: n, label: `0.${n}`, sentAt: new Date(`2026-11-0${n}T01:00:00Z`), sentTo: 'sam@test.picklemypaddle.com',
      acceptedOn: n === 3 ? '2026-11-05' : null, acceptedBy: n === 3 ? 'Sam Payer' : null, acceptedNote: null,
    }));
    const render = (query: Record<string, string>) =>
      clubPage({ admin: { login: 'a', name: null, csrf: 'x' }, isProduction: false, now: t.clock.now }, c, {
        batches: [], today: '2026-12-10', agreements, live: null, pickups: [], disputed: [], log: [], link: { working: false, lastSent: null, lastReplaced: null }, query: parseClubPageQuery((k) => query[k]),
      });
    const closed = render({});
    expect(closed).toContain('<details class="section" id="agreement" data-testid="agreement-section"><summary><h3>Agreement</h3>');
    expect(closed).toContain('<span class="small" data-testid="agreement-standing">0.3 accepted 5 Nov 2026; 0.1, 0.2, 0.4 waiting for “I agree”</span>');
    const rows = (html: string) => (html.slice(html.indexOf('data-testid="agreements"'), html.indexOf('</table>', html.indexOf('data-testid="agreements"'))).match(/<tr>/g) ?? []).length - 1;
    expect(rows(closed)).toBe(3);
    expect(closed).toContain(`<a href="/admin/clubs/${c.id}?ap=2#agreement">Next</a>`);
    const second = render({ ap: '2' });
    expect(second).toContain('<details class="section" id="agreement" open');
    expect(rows(second)).toBe(1);
    // Back to page 1 keeps it open; so does choosing how many rows.
    expect(second).toContain(`<a href="/admin/clubs/${c.id}?ap=1#agreement">Previous</a>`);
    expect(render({ an: '10' })).toContain('id="agreement" open');
    // Other tables' links don't open it, unless it is already open.
    expect(closed).not.toMatch(/href="[^"]*ap=[^"]*#(batches|change-log)"/);
    expect(render({ ap: '1', lq: 'x' })).toMatch(/<input type="hidden" name="ap" value="1">[^]*name="lq"/);
    expect(render({})).not.toContain('Not sent yet.');
    expect(clubPage({ admin: { login: 'a', name: null, csrf: 'x' }, isProduction: false, now: t.clock.now }, c, {
      batches: [], today: '2026-12-10', agreements: [], live: null, pickups: [], disputed: [], log: [], link: { working: false, lastSent: null, lastReplaced: null }, query: parseClubPageQuery(() => undefined),
    })).toContain('data-testid="agreement-standing">not sent yet</span>');
  });
});

describe('AC5: the Club Change Log', () => {
  it('logs the enquiry (Lead received, by the club) with its words, but never the contact’s name, email or phone', async () => {
    const id = await lead();
    const [e] = await log(id);
    expect(e).toMatchObject({ type: 'lead_received', actor: 'club' });
    expect(detailsLine(e!.details)).toBe('{"suburb":"Newtown","postcode":"2042","members":40,"method":"postal","preferredTimes":"Weeknights after 6","message":"We have six courts.\\nTuesdays are busy."}');
    const all = JSON.stringify((await t.db.query('SELECT * FROM club_change_log')).rows);
    for (const secret of [CONTACT.name, CONTACT.email, CONTACT.phone, 'Jo']) expect(all).not.toContain(secret);
  });

  it('a details save logs old and new values, but names, emails, phone, address and notes as "changed"; Method separately', async () => {
    const c = await customer();
    tick();
    await saveClubDetails(t.db, c.id, {
      name: 'Calm Pickleball', billingName: 'Pat Newpayer', billingEmail: 'pat@test.picklemypaddle.com', billingAddress: '2 Court St', abn: '', notes: 'Pat prefers mornings',
      contactName: 'Lee', contactEmail: 'lee@test.picklemypaddle.com', contactPhone: '02 9999 9999', suburb: 'Gosford', postcode: '2250', memberCount: '30', fulfilment: 'local',
    }, { isProduction: false, allowList: ['pat@test.picklemypaddle.com', 'lee@test.picklemypaddle.com'] }, t.clock.now);
    const [method, details] = await log(c.id);
    expect(method).toMatchObject({ type: 'method', actor: 'admin', details: { from: 'default', to: 'local' } });
    expect(details!.type).toBe('club_details');
    expect(detailsLine(details!.details)).toBe(
      '{"name":{"from":"Calm PC","to":"Calm Pickleball"},"suburb":{"from":null,"to":"Gosford"},"postcode":{"from":null,"to":"2250"},"members":{"from":null,"to":30},'
        + '"serviceArea":{"from":null,"to":"postal"},"billingName":"changed","billingEmail":"changed","billingAddress":"changed","contactName":"changed","contactEmail":"changed","contactPhone":"changed","notes":"changed"}',
    );
    const all = JSON.stringify((await t.db.query('SELECT details FROM club_change_log')).rows);
    for (const secret of ['Pat', 'Sam', 'Lee', '@', '9999', 'Court St', 'mornings']) expect(all).not.toContain(secret);
    // Saving the same values again logs nothing.
    tick();
    const club = (await findClub(t.db, c.id))!;
    await postClubDetails(await makeAdmin(t), t.db, club.id);
    expect(await log(c.id)).toHaveLength(3);
  });

  it('logs status moves, the meeting, the agreement sent and accepted (who replied, never the note), and the link, each with who did it', async () => {
    const id = await lead();
    const step = async (f: () => Promise<unknown>) => (tick(), f());
    await step(() => moveClub(t.db, id, 'meeting', t.clock.now));
    await step(() => setMeeting(t.db, id, { meetingOn: '2026-12-14', meetingTime: '18:30' }, t.clock.now));
    await step(() => setMeeting(t.db, id, { meetingOn: '2026-12-14', meetingTime: '18:30' }, t.clock.now)); // no change: nothing logged
    await step(() => sendAgreement(t.db, { clubId: id, isProduction: false, now: t.clock.now }));
    await step(() => t.db.query(`UPDATE clubs SET billing_name = 'Jo Treasurer', billing_email = 'attila+billing@test.picklemypaddle.com', billing_address = '1 Court St' WHERE id = $1`, [id]));
    const sent = (await t.db.query<{ version: number }>('SELECT version FROM club_agreements WHERE club_id = $1', [id])).rows[0]!.version;
    await step(() => recordAcceptance(t.db, { clubId: id, version: String(sent), acceptedOn: '2026-12-10', acceptedBy: 'Jo Treasurer', note: 'Jo said yes on the phone', now: t.clock.now }));
    await step(() => sendClubLink(t.db, id, { replace: true, now: t.clock.now }));
    await step(() => requestClubLink(t.db, CONTACT.email, t.clock.now));
    await step(() => setFulfilmentOverride(t.db, id, 'postal', t.clock.now));
    await step(() => setClubActive(t.db, id, false, t.clock.now));
    await step(() => setClubActive(t.db, id, false, t.clock.now)); // already inactive: nothing logged
    await step(() => setClubActive(t.db, id, true, t.clock.now));
    const entries = (await log(id)).reverse();
    expect(entries.map((e) => `${e.type}/${e.actor} ${detailsLine(e.details)}`)).toEqual([
      expect.stringMatching(/^lead_received\/club /),
      'status/admin {"from":"lead","to":"meeting"}',
      'meeting/admin {"meetingOn":{"from":null,"to":"2026-12-14"},"meetingTime":{"from":null,"to":"18:30"}}',
      `agreement_sent/admin {"version":${sent}}`,
      'status/admin {"from":"meeting","to":"agreement_sent"}',
      `agreement_accepted/admin {"version":${sent},"acceptedOn":"2026-12-10","acceptedBy":"Jo Treasurer"}`,
      'status/admin {"from":"agreement_sent","to":"active"}',
      'link_welcome/admin {}',
      'link_replaced/admin {}',
      'link_requested/club {}',
      'method/admin {"from":"default","to":"postal"}',
      'status/admin {"from":"active","to":"inactive"}',
      'status/admin {"from":"inactive","to":"active"}',
    ]);
    const all = JSON.stringify((await t.db.query('SELECT details FROM club_change_log')).rows);
    // Who replied is logged (decided 10 Dec 2026); the note and every address aren't.
    for (const secret of ['said yes', 'phone', '@', CONTACT.phone]) expect(all).not.toContain(secret);
  });

  it('on the page: newest first, 3 a page, searchable by type and details, one line of JSON, in a box that scrolls', async () => {
    const id = await lead();
    for (const to of ['meeting', 'lead', 'meeting'] as const) {
      tick();
      await moveClub(t.db, id, to, t.clock.now);
    }
    let html = await page(id);
    const rows = (s: string) => (s.match(/data-testid="change-log-row"/g) ?? []).length;
    expect(rows(html)).toBe(3);
    expect(html).toContain('<div class="scroll" role="region" aria-label="Club Change Log" tabindex="0" data-testid="log-scroll">');
    expect(html).toContain('Page 1 of 2 · 4 rows');
    expect(html).toMatch(/<tr data-testid="change-log-row"><td>[^<]+<\/td><td>Status<\/td><td>Admin<\/td><td><code>\{&quot;from&quot;:&quot;lead&quot;,&quot;to&quot;:&quot;meeting&quot;\}<\/code><\/td><\/tr>/);
    html = await page(id, '?lp=2');
    expect(html).toContain('<td>Lead received</td><td>Club</td>');
    html = await page(id, '?lq=lead+received');
    expect(rows(html)).toBe(1);
    expect(html).toContain('Page 1 of 1 · 1 row');
    expect(rows(await page(id, '?lq=Newtown'))).toBe(1); // the details' text
    expect(rows(await page(id, '?lq=STATUS'))).toBe(3); // any case
    expect(await page(id, '?lq=nothing-like-this')).toContain('Nothing in the log matches that.');
    expect(await page(id, '?lq=x')).toContain(`<a href="/admin/clubs/${id}#change-log">Clear</a>`);
  });

  it('search matches the type’s words, its key, who made it and the details', () => {
    const e: ChangeEntry = { id: '1', type: 'link_requested', actor: 'club', details: { suburb: 'Newtown' }, at: new Date() };
    expect(matchesLogSearch(e, '')).toBe(true);
    expect(matchesLogSearch(e, 'club link REQUESTED')).toBe(true);
    expect(matchesLogSearch(e, 'link_requested')).toBe(true);
    expect(matchesLogSearch(e, 'club')).toBe(true);
    expect(matchesLogSearch(e, 'newtown')).toBe(true);
    expect(matchesLogSearch(e, 'gosford')).toBe(false);
  });

  it('migration 33 backfills the enquiry, link events, agreements sent and accepted, and the current Method override', async () => {
    t = await makeApp();
    const db = (extra = await emptyDb());
    await db.exec('CREATE TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const m of MIGRATIONS.filter((x) => x.version < 33)) {
      await db.exec(m.sql);
      await db.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]);
    }
    const lead = (await db.query<{ id: string }>(
      `INSERT INTO clubs (name, status, is_test, suburb, venue_postcode, contact_name, contact_email, contact_phone, club_size, lead_message, preferred_times, fulfilment_default, fulfilment_override, fulfilment_override_at, created_at)
       VALUES ('Old Lead PC', 'meeting', true, 'Newtown', '2042', 'Jo', 'jo@test.picklemypaddle.com', '0412 345 678', 40, 'Hi', NULL, 'local', 'postal', '2026-12-02T00:00:00Z', '2026-12-01T00:00:00Z') RETURNING id`,
    )).rows[0]!.id;
    const admin = (await db.query<{ id: string }>(
      `INSERT INTO clubs (name, status, is_test, billing_name, billing_email, billing_address, created_at) VALUES ('Old Customer PC', 'active', true, 'Sam', 'sam@test.picklemypaddle.com', '1 St', '2026-11-01T00:00:00Z') RETURNING id`,
    )).rows[0]!.id;
    await db.query(`INSERT INTO club_link_events (club_id, kind, at) VALUES ($1, 'requested', '2026-12-03T00:00:00Z'), ($1, 'batch', '2026-12-04T00:00:00Z')`, [admin]);
    await db.query(
      `INSERT INTO club_agreements (club_id, version, sha256, sent_at, sent_to, schedule, accepted_on, accepted_by, accepted_recorded_at)
       VALUES ($1, 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '2026-12-05T00:00:00Z', 'sam@test.picklemypaddle.com', '[]', '2026-12-06', 'Sam', '2026-12-06T01:00:00Z')`,
      [admin],
    );
    expect(await migrate(db)).toBe(LATEST_VERSION);
    const rows = async (id: string) =>
      (await db.query<{ type: string; actor: string; details: unknown; at: Date }>('SELECT type, actor, details, at FROM club_change_log WHERE club_id = $1 ORDER BY at', [id])).rows
        .map((r) => `${r.type}/${r.actor} ${detailsLine((typeof r.details === 'string' ? JSON.parse(r.details) : r.details) as never)} ${new Date(r.at).toISOString().slice(0, 10)}`);
    expect(await rows(lead)).toEqual([
      'lead_received/club {"suburb":"Newtown","postcode":"2042","members":40,"method":"local","message":"Hi"} 2026-12-01',
      'method/admin {"to":"postal","backfilled":true} 2026-12-02',
    ]);
    expect(await rows(admin)).toEqual([
      'link_requested/club {} 2026-12-03',
      'link_batch/system {} 2026-12-04',
      'agreement_sent/admin {"version":1} 2026-12-05',
      'agreement_accepted/admin {"version":1,"acceptedOn":"2026-12-06","acceptedBy":"Sam"} 2026-12-06', // migration 34
    ]);
    const all = JSON.stringify((await db.query('SELECT details FROM club_change_log')).rows);
    for (const secret of ['Jo', '@', '0412']) expect(all).not.toContain(secret);
  });

  it('a club’s entries go with it (a lead deleted after 12 months)', async () => {
    const id = await lead();
    await t.db.query('DELETE FROM clubs WHERE id = $1', [id]);
    expect((await t.db.query('SELECT 1 FROM club_change_log')).rows).toHaveLength(0);
  });
});

describe('AC6: the enquiry in HubSpot', () => {
  it('two company properties, made by hubspot-setup, carry the message and preferred times', async () => {
    const byName = new Map(COMPANY_PROPERTIES.map((p) => [p.name, p]));
    expect(byName.get('pmp_club_enquiry_message')).toMatchObject({ label: 'Club enquiry message', type: 'string', fieldType: 'textarea' });
    expect(byName.get('pmp_club_preferred_times')).toMatchObject({ label: 'Club preferred meeting times', type: 'string', fieldType: 'textarea' });
    const m = mapClub({ id: 'c1', name: 'X', status: 'lead', is_test: false, billing_name: null, billing_email: null, contact_name: 'Jo', contact_email: 'jo@example.com', crm_company_id: null, crm_contact_id: null, meeting_on: null, meeting_time: null, meeting_minutes: null, fulfilment_default: null, fulfilment_override: null, lead_message: 'Six courts', preferred_times: 'Weeknights', batches: [] });
    expect(m.company).toMatchObject({ enquiryMessage: 'Six courts', preferredTimes: 'Weeknights' });
  });
});
