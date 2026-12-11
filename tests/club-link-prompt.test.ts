/**
 * SCRUM-130: when a club's billing or enquiry email changes in admin, the page offers to Replace the club
 * link (so a departed committee member's copy stops working), and the Club link section says when the link
 * was last sent and replaced. The prompt is an offer, never automatic: nothing is revoked or emailed by a save.
 *
 *  AC4 A changed billing or enquiry email shows the prompt; a changed name, phone, address, venue or Method
 *      doesn't; an Inactive club or one with no working link doesn't.
 *  AC5 Replace through the prompt revokes the old links, sends the new one and is in the Club Change Log.
 *  AC6 The Club link section says when the link was last sent and last replaced (or that it never was).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { findClub, createClub, setClubActive } from '../src/clubs/clubs.js';
import { clubChangeLog } from '../src/clubs/change-log.js';
import { clubForLinkToken, clubLinkRequestsSettled, sendClubLink } from '../src/clubs/link.js';
import { processOutbox } from '../src/email/outbox.js';
import { ALERT_TO, type EmailMessage } from '../src/email/sender.js';
import { makeAdmin, postClubDetails, type TestAdmin } from './helpers/admin.js';
import { makeApp, SITE, type TestApp } from './helpers/app.js';

let t: TestApp;
afterEach(async () => {
  await (t as TestApp | undefined)?.close();
  t = undefined as unknown as TestApp;
});

const BILLING = 'sam@test.picklemypaddle.com';
const NEW_BILLING = 'pat@test.picklemypaddle.com';
const ALLOW = [BILLING, NEW_BILLING, 'kim@test.picklemypaddle.com', 'jo@test.picklemypaddle.com', ALERT_TO];

const sendMail = async () => {
  const sent: EmailMessage[] = [];
  await processOutbox({ db: t.db, sender: { name: 'fake', send: async (m) => (sent.push(m), { id: 'e' }) }, settings: { isProduction: false, allowList: ALLOW, siteUrl: SITE, adminUrl: 'https://admin.test' }, now: () => t.clock.now });
  return sent;
};
const tokenIn = (sent: EmailMessage[]) => sent.map((m) => /\/club#([A-Za-z0-9_-]{43})/.exec(m.text)?.[1]).find(Boolean)!;

/** An Active club whose link has been sent and delivered. */
async function clubWithLink(opts: { link?: boolean } = {}) {
  t = await makeApp();
  t.clock.now = new Date('2026-12-10T01:00:00Z');
  const club = await createClub(t.db, { name: 'Calm PC', billingName: 'Sam Payer', billingEmail: BILLING, billingAddress: '1 Court St, Gosford NSW 2250', abn: null, notes: null }, { isProduction: false, now: t.clock.now });
  let token = '';
  if (opts.link !== false) {
    await sendClubLink(t.db, club.id, { replace: false, now: t.clock.now });
    token = tokenIn(await sendMail());
  }
  return { club, token, admin: await makeAdmin(t, { emailAllowList: ALLOW }) };
}
const location = (r: Response) => r.headers.get('location');
const prompt = (html: string) => /data-testid="replace-prompt"/.test(html);
const club = async (admin: TestAdmin, id: string, query = '') => (await admin.get(`/admin/clubs/${id}${query}`)).text();

describe('the Replace prompt after a contact change (AC4)', () => {
  it('a changed billing email redirects with the prompt, and the page offers the Replace button', async () => {
    const { club: c, admin } = await clubWithLink();
    const r = await postClubDetails(admin, t.db, c.id, { billingEmail: NEW_BILLING });
    expect(r.status).toBe(303);
    expect(location(r)).toBe(`/admin/clubs/${c.id}?done=club_saved&replace=1#replace-prompt`);
    const html = await club(admin, c.id, '?done=club_saved&replace=1');
    expect(prompt(html)).toBe(true);
    expect(html).toContain('A contact’s email changed');
    expect(html).toContain(`action="/admin/clubs/${c.id}/link/replace"`);
    // An offer only: nothing was revoked or emailed by the save.
    expect(await sendMail()).toEqual([]);
  });

  it('a changed enquiry contact email does the same', async () => {
    const { club: c, admin } = await clubWithLink();
    const r = await postClubDetails(admin, t.db, c.id, { contactEmail: 'kim@test.picklemypaddle.com' });
    expect(location(r)).toBe(`/admin/clubs/${c.id}?done=club_saved&replace=1#replace-prompt`);
  });

  it('a changed name, phone, address, ABN, venue size or notes does not', async () => {
    const { club: c, admin } = await clubWithLink();
    for (const change of [{ billingName: 'Pat Payer' }, { contactPhone: '0400 000 000' }, { billingAddress: '2 Court St, Gosford NSW 2250' }, { name: 'Calmer PC' }, { memberCount: '40' }, { notes: 'Hi' }, { contactName: 'Kim' }]) {
      const r = await postClubDetails(admin, t.db, c.id, change);
      expect(location(r), JSON.stringify(change)).toBe(`/admin/clubs/${c.id}?done=club_saved`);
    }
  });

  it('saving the same email again does not', async () => {
    const { club: c, admin } = await clubWithLink();
    expect(location(await postClubDetails(admin, t.db, c.id, { billingEmail: BILLING.toUpperCase() }))).toBe(`/admin/clubs/${c.id}?done=club_saved`);
  });

  it('a club with no working link, or one that is no longer Active, is not asked', async () => {
    const none = await clubWithLink({ link: false });
    expect(location(await postClubDetails(none.admin, t.db, none.club.id, { billingEmail: NEW_BILLING }))).toBe(`/admin/clubs/${none.club.id}?done=club_saved`);
    await t.close();

    const { club: c, admin } = await clubWithLink();
    await t.db.query(`UPDATE clubs SET status = 'inactive' WHERE id = $1`, [c.id]);
    expect(location(await postClubDetails(admin, t.db, c.id, { billingEmail: NEW_BILLING }))).toBe(`/admin/clubs/${c.id}?done=club_saved`);
    void setClubActive;
  });

  it('a link that was replaced away or revoked is not a working link, so no prompt (AC4)', async () => {
    const { club: c, admin } = await clubWithLink();
    await t.db.query('UPDATE club_link_tokens SET revoked_at = now() WHERE club_id = $1', [c.id]);
    expect(location(await postClubDetails(admin, t.db, c.id, { billingEmail: NEW_BILLING }))).toBe(`/admin/clubs/${c.id}?done=club_saved`);
    expect(prompt(await club(admin, c.id, '?replace=1'))).toBe(false);
  });

  it('a made-up ?replace=1 shows nothing when there is no working link', async () => {
    const { club: c, admin } = await clubWithLink({ link: false });
    expect(prompt(await club(admin, c.id, '?replace=1'))).toBe(false);
  });

  it('the prompt is not on the page unless asked for', async () => {
    const { club: c, admin } = await clubWithLink();
    expect(prompt(await club(admin, c.id))).toBe(false);
  });
});

describe('Replace through the prompt (AC5)', () => {
  it('stops the old link, sends the new one to the new address, and is in the Club Change Log', async () => {
    const { club: c, token: oldToken, admin } = await clubWithLink();
    await postClubDetails(admin, t.db, c.id, { billingEmail: NEW_BILLING });
    expect(await clubForLinkToken(t.db, oldToken)).not.toBeNull();
    const r = await admin.post(`/admin/clubs/${c.id}/link/replace`);
    expect(r.status).toBe(303);
    await clubLinkRequestsSettled();
    expect(await clubForLinkToken(t.db, oldToken)).toBeNull();
    const sent = await sendMail();
    expect(sent.map((m) => m.to)).toEqual([NEW_BILLING]);
    const fresh = tokenIn(sent);
    expect(await clubForLinkToken(t.db, fresh)).toMatchObject({ id: c.id });
    const types = (await clubChangeLog(t.db, c.id)).map((e) => e.type);
    expect(types).toContain('club_details');
    expect(types).toContain('link_replaced');
    expect((await findClub(t.db, c.id))!.billingEmail).toBe(NEW_BILLING);
  });
});

describe('when the link was last sent and replaced (AC6)', () => {
  it('says never replaced for a link that was only sent, with the day it was sent', async () => {
    const { club: c, admin } = await clubWithLink();
    const html = await club(admin, c.id);
    expect(html).toContain('data-testid="link-dates"');
    expect(html).toMatch(/Last sent:[^<]*10 Dec 2026/);
    expect(html).toMatch(/Last replaced:[^<]*never/i);
  });

  it('shows the day of the latest Replace', async () => {
    const { club: c, admin } = await clubWithLink();
    t.clock.now = new Date('2026-12-20T01:00:00Z');
    await sendClubLink(t.db, c.id, { replace: true, now: t.clock.now });
    const html = await club(admin, c.id);
    expect(html).toMatch(/Last replaced:[^<]*20 Dec 2026/);
    expect(html).toMatch(/Last sent:[^<]*20 Dec 2026/);
  });

  it('a send newer than the last Replace shows both days (AC6)', async () => {
    const { club: c, admin } = await clubWithLink();
    t.clock.now = new Date('2026-12-12T01:00:00Z');
    await sendClubLink(t.db, c.id, { replace: true, now: t.clock.now });
    t.clock.now = new Date('2026-12-15T01:00:00Z');
    await sendClubLink(t.db, c.id, { replace: false, now: t.clock.now });
    const html = await club(admin, c.id);
    expect(html).toMatch(/Last sent:[^<]*15 Dec 2026/);
    expect(html).toMatch(/Last replaced:[^<]*12 Dec 2026/);
  });

  it('a link that went out only with the welcome, a batch email or a request is still "sent" (AC6)', async () => {
    const { club: c, admin } = await clubWithLink({ link: false });
    for (const [kind, at] of [['welcome', '2026-12-11T01:00:00Z'], ['batch', '2026-12-13T01:00:00Z'], ['requested', '2026-12-14T01:00:00Z']] as const) {
      await t.db.query('INSERT INTO club_link_events (club_id, kind, at) VALUES ($1, $2, $3)', [c.id, kind, at]);
    }
    const html = await club(admin, c.id);
    expect(html).toMatch(/Last sent:[^<]*14 Dec 2026/);
    expect(html).toMatch(/Last replaced:[^<]*never/i);
  });

  it('a club that never had a link says so', async () => {
    const { club: c, admin } = await clubWithLink({ link: false });
    expect(await club(admin, c.id)).toMatch(/Last sent:[^<]*never/i);
  });
});
