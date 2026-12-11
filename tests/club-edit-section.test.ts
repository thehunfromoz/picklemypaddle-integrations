/**
 * SCRUM-130, follow-on from Attila's UAT (11 Dec 2026): the club page keeps its editing actions together in
 * "Edit the club's details", and the Replace prompt is right under Save, where it can't be missed.
 *
 *  F1 Inside the section, in order: the details form and Save, the prompt, Club link (or the not-Active note),
 *     Agreement, then Make inactive or Reactivate / Reopen. None of these appear anywhere else.
 *  F2 The details form keeps its one Save; every other action is its own form beside it, never inside it.
 *  F3 A save that raised the prompt lands on it (#replace-prompt) with the section open.
 *  F4 Open after any action inside the section and after their errors; closed on a plain visit.
 *  F5 The Agreement table's pager and Rows open the section and the Agreement part.
 *  F6 The section's line says where the agreement stands and when the link was last sent.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { clubPage, EDIT_SECTION_DONE, parseClubPageQuery, type ClubPageData } from '../src/admin/club-pages.js';
import { sendAgreement } from '../src/clubs/agreements.js';
import { createClub, findClub, type Club } from '../src/clubs/clubs.js';
import { createLead, validateLead } from '../src/clubs/leads.js';
import { sendClubLink } from '../src/clubs/link.js';
import { processOutbox } from '../src/email/outbox.js';
import { makeAdmin, postClubDetails } from './helpers/admin.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => {
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

const BILLING = 'sam@test.picklemypaddle.com';
const NEW_BILLING = 'pat@test.picklemypaddle.com';
const ALLOW = [BILLING, NEW_BILLING];

async function activeClub(opts: { link?: boolean; agreement?: boolean } = {}): Promise<Club> {
  t = await makeApp();
  t.clock.now = new Date('2026-12-10T01:00:00Z');
  const c = await createClub(t.db, { name: 'Calm PC', billingName: 'Sam Payer', billingEmail: BILLING, billingAddress: '1 Court St, Gosford NSW 2250', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  if (opts.link !== false) {
    await sendClubLink(t.db, c.id, { replace: false, now: t.clock.now });
    // Delivered, so the link is a working one.
    await processOutbox({ db: t.db, sender: { name: 'fake', send: async () => ({ id: 'e' }) }, settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: 'https://admin.test' }, now: () => t.clock.now });
  }
  if (opts.agreement) await sendAgreement(t.db, { clubId: c.id, isProduction: false, now: t.clock.now });
  return (await findClub(t.db, c.id))!;
}
const admin = () => makeAdmin(t, { emailAllowList: ALLOW });
const page = async (id: string, query = '') => (await (await admin()).get(`/admin/clubs/${id}${query}`)).text();

/** The Edit section's own markup; a nested <details> closes before it does. */
function edit(html: string): string {
  const start = html.indexOf('data-testid="edit-section"');
  expect(start, 'the Edit section').toBeGreaterThan(-1);
  let depth = 1;
  const re = /<details\b|<\/details>/g;
  re.lastIndex = start;
  for (let m; (m = re.exec(html)); ) if ((depth += m[0] === '</details>' ? -1 : 1) === 0) return html.slice(start, m.index);
  throw new Error('the Edit section never closes');
}
const isOpen = (html: string) => /<details class="section" id="details" open data-testid="edit-section">/.test(html);
const detailsFormOf = (html: string) => {
  const i = html.indexOf('data-testid="club-details"');
  return html.slice(i, html.indexOf('</form>', i));
};

describe('F1: the editing actions are together, in order', () => {
  it('details and Save, the prompt, Club link, Agreement, Make inactive; none of them outside the section', async () => {
    const c = await activeClub({ agreement: true });
    const html = await page(c.id, '?done=club_saved&replace=1');
    const inside = edit(html);
    const at = (s: string) => {
      const i = inside.indexOf(s);
      expect(i, s).toBeGreaterThan(-1);
      return i;
    };
    const order = [
      at('data-testid="club-details"'), at('data-testid="details-save"'), at('data-testid="replace-prompt"'), at('<h3 id="club-link">Club link</h3>'),
      at('data-testid="agreement-section"'), at('<h3>Active or inactive</h3>'), at('>Make inactive</button>'),
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const outside = html.replace(inside, '');
    for (const s of ['data-testid="replace-prompt"', 'Club link</h3>', 'data-testid="agreement-section"', '/active"', '/link/send"', '/link/replace"', '/agreement/send"']) {
      expect(outside, s).not.toContain(s);
    }
  });

  it('an inactive club: the link note and Reactivate / Reopen are inside the section', async () => {
    const c = await activeClub();
    await t.db.query(`UPDATE clubs SET status = 'inactive' WHERE id = $1`, [c.id]);
    const inside = edit(await page(c.id));
    expect(inside).toContain('<h3 id="club-link">Club link</h3>');
    expect(inside).toContain('isn’t Active, so its link shows');
    expect(inside).toContain('>Reactivate</button>');
    expect(inside).toContain('>Reopen as a lead</button>');
    const outside = (await page(c.id)).replace(inside, '');
    for (const s of ['>Reactivate</button>', '>Reopen as a lead</button>', 'Club link</h3>']) expect(outside, s).not.toContain(s);
  });
});

describe('F2: one details form, the other actions beside it', () => {
  it('the details form has only its Save, and no form inside it', async () => {
    const c = await activeClub({ agreement: true });
    const form = detailsFormOf(await page(c.id, '?done=club_saved&replace=1'));
    expect(form.match(/<button/g)).toHaveLength(1);
    expect(form).toContain('data-testid="details-save"');
    expect(form).not.toContain('<form');
    expect(form).not.toMatch(/Replace|Send|Make inactive|Record acceptance/);
  });

  it('each action posts to its own route', async () => {
    const c = await activeClub({ agreement: true });
    const inside = edit(await page(c.id, '?replace=1'));
    for (const route of ['link/send', 'link/replace', 'agreement/send', 'agreement/accept', 'active']) {
      expect(inside, route).toContain(`<form method="post" action="/admin/clubs/${c.id}/${route}"`);
    }
  });
});

describe('F3: the prompt is right under Save and the save lands on it', () => {
  it('the save redirects to #replace-prompt, and the page draws the section open with the prompt straight after Save', async () => {
    const c = await activeClub();
    const r = await postClubDetails(await admin(), t.db, c.id, { billingEmail: NEW_BILLING });
    expect(r.headers.get('location')).toBe(`/admin/clubs/${c.id}?done=club_saved&replace=1#replace-prompt`);
    const html = await page(c.id, '?done=club_saved&replace=1');
    expect(isOpen(html)).toBe(true);
    expect(html).toMatch(/data-testid="details-save">Save<\/button>\s*<\/form>\s*<div class="flash warn" role="status" id="replace-prompt" data-testid="replace-prompt">/);
  });

  it('the prompt opens the section on its own, whatever the done message', async () => {
    const c = await activeClub();
    const html = await page(c.id, '?replace=1');
    expect(isOpen(html)).toBe(true);
    expect(edit(html)).toContain('data-testid="replace-prompt"');
  });

  it('a save that raised no prompt has no fragment', async () => {
    const c = await activeClub();
    const r = await postClubDetails(await admin(), t.db, c.id, { contactPhone: '0400 000 000' });
    expect(r.headers.get('location')).toBe(`/admin/clubs/${c.id}?done=club_saved`);
  });
});

describe('F4: open after its actions and their errors, closed otherwise', () => {
  it('closed on a plain visit, and after an action elsewhere on the page', async () => {
    const c = await activeClub();
    expect(isOpen(await page(c.id))).toBe(false);
    expect(isOpen(await page(c.id, '?done=batch_created'))).toBe(false);
    expect(isOpen(await page(c.id, '?done=nonsense'))).toBe(false);
    expect(isOpen(await page(c.id, '?done=stage_moved'))).toBe(false); // the Pipeline is outside the section
  });

  it('a Pipeline move leaves it closed; Reopen (inside it) opens it, and so does its error', async () => {
    const c = await activeClub();
    const a = await admin();
    const lead = validateLead({ clubName: 'Quiet PC', suburb: 'Newtown', postcode: '2042', contactName: 'Jo', contactEmail: BILLING, contactPhone: '0412 345 678', memberCount: '40', message: '', preferredTimes: '' }, { isProduction: false, allowList: ALLOW });
    if (!lead.ok) throw new Error('bad fixture');
    const leadId = (await createLead(t.db, lead.input, { isProduction: false, now: t.clock.now })).clubId;
    const moved = await a.post(`/admin/clubs/${leadId}/stage`, { to: 'meeting' });
    expect(moved.headers.get('location')).toBe(`/admin/clubs/${leadId}?done=stage_moved`);
    expect(isOpen(await page(leadId, '?done=stage_moved'))).toBe(false);

    await t.db.query(`UPDATE clubs SET status = 'inactive' WHERE id = $1`, [c.id]);
    const wrong = await a.post(`/admin/clubs/${c.id}/stage`, { to: 'meeting' }); // only Reopen as a lead is offered
    expect(wrong.status).toBe(400);
    expect(isOpen(await wrong.text())).toBe(true);
    const reopened = await a.post(`/admin/clubs/${c.id}/stage`, { to: 'lead' });
    expect(reopened.headers.get('location')).toBe(`/admin/clubs/${c.id}?done=club_reopened`);
    expect(await page(c.id, '?done=club_reopened')).toContain('Reopened as a lead.');
  });

  it('open after each of its own actions', async () => {
    const c = await activeClub();
    for (const done of EDIT_SECTION_DONE) expect(isOpen(await page(c.id, `?done=${done}`)), done).toBe(true);
    expect([...EDIT_SECTION_DONE].sort()).toEqual([
      'agreement_accepted', 'agreement_accepted_active', 'agreement_sent', 'club_active', 'club_inactive', 'club_reopened', 'club_saved', 'club_saved_override', 'club_saved_venue', 'link_replaced', 'link_sent',
    ]);
  });

  it('every redirect from an action inside the section is one that opens it', async () => {
    const c = await activeClub({ agreement: true });
    const a = await admin();
    const done = async (path: string, fields: Record<string, string> = {}) => new URL((await a.post(path, fields)).headers.get('location')!, 'http://x').searchParams.get('done')!;
    const seen = [
      await done(`/admin/clubs/${c.id}/link/send`),
      await done(`/admin/clubs/${c.id}/link/replace`),
      await done(`/admin/clubs/${c.id}/agreement/send`),
      await done(`/admin/clubs/${c.id}/active`, { active: 'no' }),
      await done(`/admin/clubs/${c.id}/active`, { active: 'yes' }),
    ];
    // Recording the reply on a club that is already Active.
    await sendAgreement(t.db, { clubId: c.id, isProduction: false, now: t.clock.now });
    const version = /<select name="version"><option value="(\d+)"/.exec(await page(c.id))![1]!;
    seen.push(await done(`/admin/clubs/${c.id}/agreement/accept`, { version, acceptedOn: '2026-12-10', acceptedBy: 'Sam Payer', note: '' }));
    expect(seen.at(-1)).toBe('agreement_accepted');
    for (const d of seen) expect(EDIT_SECTION_DONE as readonly string[], d).toContain(d);
  });

  it('open after an error from one of its actions', async () => {
    const c = await activeClub({ agreement: true });
    const a = await admin();
    // A lead can't be made inactive here; a reply needs a name; a lead has no link to send.
    const lead = validateLead({ clubName: 'Quiet PC', suburb: 'Newtown', postcode: '2042', contactName: 'Jo', contactEmail: BILLING, contactPhone: '0412 345 678', memberCount: '40', message: '', preferredTimes: '' }, { isProduction: false, allowList: ALLOW });
    if (!lead.ok) throw new Error('bad fixture');
    const leadId = (await createLead(t.db, lead.input, { isProduction: false, now: t.clock.now })).clubId;
    for (const [path, fields] of [
      [`/admin/clubs/${leadId}/active`, { active: 'no' }],
      [`/admin/clubs/${c.id}/agreement/accept`, { version: '999', acceptedOn: '2026-12-10', acceptedBy: '' }],
      [`/admin/clubs/${leadId}/link/send`, {}],
      [`/admin/clubs/${leadId}/link/replace`, {}],
      [`/admin/clubs/${leadId}/agreement/send`, {}],
    ] as const) {
      const r = await a.post(path, fields);
      expect(r.status, path).toBe(400);
      expect(isOpen(await r.text()), path).toBe(true);
    }
  });
});

describe('F5: the Agreement table still lands where it is', () => {
  it('its pager and Rows open the section and the Agreement part, and its links point at #agreement', async () => {
    const c = await activeClub({ agreement: true });
    for (const q of ['?ap=1', '?an=10']) {
      const html = await page(c.id, q);
      expect(isOpen(html), q).toBe(true);
      expect(edit(html), q).toContain('<details class="section" id="agreement" open');
      expect(edit(html), q).toMatch(new RegExp(`href="/admin/clubs/${c.id}\\?ap=\\d+[^"]*#agreement"|action="/admin/clubs/${c.id}#agreement"`));
    }
  });
});

describe('F6: the section says where things stand', () => {
  const base = (club: Club, over: Partial<ClubPageData> = {}): string =>
    clubPage({ admin: { login: 'a', name: null, csrf: 'x' }, isProduction: false, now: new Date('2026-12-11T01:00:00Z') }, club, {
      batches: [], today: '2026-12-11', agreements: [], live: null, pickups: [], disputed: [], log: [],
      link: { working: true, lastSent: new Date('2026-12-10T01:00:00Z'), lastReplaced: null }, query: parseClubPageQuery(() => undefined), ...over,
    });
  const line = (html: string) => /data-testid="edit-standing">([^<]*)</.exec(html)?.[1];

  it('the agreement standing and when the link was last sent', async () => {
    const c = await activeClub({ link: false });
    const agreements = [{ id: '1', version: 3, label: '0.3', sentAt: new Date('2026-11-01T01:00:00Z'), sentTo: BILLING, acceptedOn: '2026-11-05', acceptedBy: 'Sam Payer', acceptedNote: null }];
    expect(line(base(c, { agreements }))).toBe('Agreement 0.3 accepted 5 Nov 2026 · club link last sent 10 Dec 2026');
    expect(line(base(c, { link: { working: false, lastSent: null, lastReplaced: null } }))).toBe('Agreement not sent yet · club link last sent never');
  });

  it('a lead with nothing sent has no line', async () => {
    t = await makeApp();
    const lead = validateLead({ clubName: 'Quiet PC', suburb: 'Newtown', postcode: '2042', contactName: 'Jo', contactEmail: BILLING, contactPhone: '0412 345 678', memberCount: '40', message: '', preferredTimes: '' }, { isProduction: false, allowList: ALLOW });
    if (!lead.ok) throw new Error('bad fixture');
    const id = (await createLead(t.db, lead.input, { isProduction: false, now: t.clock.now })).clubId;
    expect(line(base((await findClub(t.db, id))!))).toBeUndefined();
  });
});
