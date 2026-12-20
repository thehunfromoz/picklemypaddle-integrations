/**
 * SCRUM-120: the club guide (docs/customer-guide/club-guide.md and club-one-page.md).
 *
 * AC2: the guide matches the pricing, commission, turnaround and postage rules in force.
 * AC3: every email a club receives is named and explained.
 * AC4 (the parts testable here): the pages build, links and images resolve, and nothing meant for the
 *     owner only reaches the public site (the site's own tests check the same words, CSP and axe).
 * Open facts stay visibly open until they are decided.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FREE_RETURN_MIN_REGRITTED } from '../src/clubs/return-postage.js';
import { POSTAGE_ALLOWANCE_MIN } from '../src/clubs/clubs.js';
import { TURNAROUND_BUSINESS_DAYS } from '../src/orders/dates.js';
import { PRICE_LISTS } from '../src/pricing/terms.js';
import { TEMPLATES } from '../src/email/templates.js';

// Line breaks in the Markdown must not matter to a sentence match.
const flat = (s: string) => s.replace(/\s+/g, ' ');
const guide = flat(readFileSync('docs/customer-guide/club-guide.md', 'utf8'));
const guideLines = readFileSync('docs/customer-guide/club-guide.md', 'utf8');
const onePage = flat(readFileSync('docs/customer-guide/club-one-page.md', 'utf8'));
const onePageLines = readFileSync('docs/customer-guide/club-one-page.md', 'utf8');
const index = readFileSync('docs/customer-guide/index.md', 'utf8');

/** The phrase in the guide's email table that names each email a club gets. */
const CLUB_EMAILS: Record<string, string> = {
  club_lead_ack: 'Thanks for getting in touch about your club',
  club_agreement: 'please reply "I agree"',
  club_link: 'Welcome to PickleMyPaddle: your club page',
  club_pickup: 'Pickup request … received',
  club_posted: 'Box … announced',
  club_invoice: 'Invoice … for …',
  club_adjustment: 'invoice … reduced by …',
  club_returned: 'is on its way back',
};
/** Emails that go to the owner, never to a club. */
const OWNER_ONLY = ['alert_club_lead', 'alert_club_pickup', 'alert_club_posted'];

const money = (cents: number) => `A$${cents / 100}`;

describe('the club guide matches how the service works (SCRUM-120)', () => {
  it('every email a club receives is named in the guide, and a new one fails here', () => {
    const clubKinds = TEMPLATES.filter((t) => t.startsWith('club_'));
    expect(clubKinds.sort()).toEqual(Object.keys(CLUB_EMAILS).sort());
    for (const [kind, phrase] of Object.entries(CLUB_EMAILS)) expect(guide, kind).toContain(phrase);
    for (const kind of OWNER_ONLY) expect(TEMPLATES, kind).toContain(kind);
    expect(guide).not.toContain('Club enquiry:');
    expect(guide).not.toContain('Box on its way');
  });

  it('the price, the club’s share, the turnaround and the postage rules are the ones in force', () => {
    const list = PRICE_LISTS[PRICE_LISTS.length - 1]!;
    const share = list.pricePerPaddleCents - list.clubRemitPerPaddleCents;
    for (const page of [guide, onePage]) {
      expect(page).toContain(`${money(list.pricePerPaddleCents)} a paddle`);
      expect(page).toContain(money(list.clubRemitPerPaddleCents));
      expect(page).toContain(`${money(share)} a paddle`);
      expect(page).toContain(`${TURNAROUND_BUSINESS_DAYS} business days`);
      expect(page).toContain(`${POSTAGE_ALLOWANCE_MIN} paddles or more`);
      expect(page).toContain(`at least ${FREE_RETURN_MIN_REGRITTED} paddles`);
    }
  });

  it('every step of the path is in the guide, in order', () => {
    const headings = [...guideLines.matchAll(/^## (\d)\. (.+)$/gm)].map((m) => `${m[1]}. ${m[2]}`);
    expect(headings).toEqual([
      '1. Talk to us',
      '2. The agreement',
      "3. Your club's private link",
      '4. Prepare a batch',
      '5. Get the batch to us',
      '6. Re-grit, invoice, pay',
      '7. Your paddles come back',
    ]);
    expect(onePageLines.match(/^\| \d\. /gm)).toHaveLength(7);
  });

  it('what is not decided is still marked, not guessed', () => {
    for (const open of ['GST wording', 'how paddles are tagged', 'overdue', 'agreement version in force']) {
      for (const page of [guide, onePage]) expect(page, open).toMatch(new RegExp(`\\[To confirm:[^\\]]*${open}`));
    }
  });

  it('the guide never carries what only the owner should see, or a starting point', () => {
    for (const word of ['Tailscale', 'HubSpot', 'internal note', 'Internal note', 'admin', 'Admin', 'SCRUM-', 'postage reason', 'ssh ']) {
      expect(guide + onePage, word).not.toContain(word);
    }
    expect(guide + onePage).not.toMatch(/drive[- ]time|minutes' drive|home suburb/i);
  });

  it('is listed in the guide index and links the one-page version both ways', () => {
    expect(index).toContain('(club-guide.md)');
    expect(index).toContain('(club-one-page.md)');
    expect(guide).toContain('(club-one-page.md)');
    expect(onePage).toContain('(club-guide.md)');
  });
});
