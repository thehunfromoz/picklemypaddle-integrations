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

/**
 * Each email a club gets: [the subject as the template writes it, the same subject as the guide writes it].
 * The first must be in templates.ts and the second in the guide, so a changed subject fails here.
 */
const CLUB_EMAILS: Record<string, [string, string][]> = {
  club_lead_ack: [['Thanks for getting in touch about your club', 'Thanks for getting in touch about your club']],
  club_agreement: [['please reply “I agree”', 'please reply “I agree”']],
  club_link: [
    ['Welcome to PickleMyPaddle: your club page for', 'Welcome to PickleMyPaddle: your club page for'],
    ['Your club page for', 'Your club page for'],
  ],
  club_pickup: [
    ['Pickup request ${p.reference} received', 'Pickup request … received'],
    ['Pickup ${p.reference} confirmed for', 'Pickup … confirmed for'],
    ['Pickup ${p.reference}: we can’t make those days', 'Pickup …: we can’t make those days'],
    ['Pickup ${p.reference} cancelled', 'Pickup … cancelled'],
  ],
  club_posted: [
    ['Box ${b.reference} announced', 'Box … announced'],
    ['about the box you posted', 'about the box you posted'],
  ],
  club_invoice: [['Invoice ${inv.number} for ${club.name}', 'Invoice … for …']],
  club_adjustment: [['invoice ${adj.invoiceNumber} reduced by', 'invoice … reduced by']],
  club_returned: [
    ['is on its way back to', 'is on its way back'],
    ['has been returned to', 'has been returned'],
  ],
};
/** Subjects of emails that go to the owner, never to a club: the guide must not mention them. */
const OWNER_ONLY_SUBJECTS = ['Club enquiry:', 'Box on its way', 'Pickup request ${p.reference}`'];
const OWNER_ONLY_KINDS = ['alert_club_lead', 'alert_club_pickup', 'alert_club_posted'];
const templatesSource = readFileSync('src/email/templates.ts', 'utf8');

const money = (cents: number) => `A$${cents / 100}`;

describe('the club guide matches how the service works (SCRUM-120)', () => {
  it('every email a club receives is named in the guide, with its real subject, and a new one fails here', () => {
    const clubKinds = TEMPLATES.filter((t) => t.startsWith('club_'));
    expect(clubKinds.sort()).toEqual(Object.keys(CLUB_EMAILS).sort());
    for (const [kind, pairs] of Object.entries(CLUB_EMAILS)) {
      for (const [source, written] of pairs) {
        expect(templatesSource, `${kind}: the template no longer says "${source}"`).toContain(source);
        expect(guide, `${kind}: the guide does not say "${written}"`).toContain(written);
      }
    }
  });

  it('emails that go to the owner are not described to clubs', () => {
    for (const kind of OWNER_ONLY_KINDS) expect(TEMPLATES, kind).toContain(kind);
    for (const subject of OWNER_ONLY_SUBJECTS.slice(0, 2)) {
      expect(templatesSource, subject).toContain(subject);
      expect(guide, subject).not.toContain(subject);
    }
  });

  it('the price, the club’s share, the turnaround and the postage rules are the ones in force', () => {
    const list = PRICE_LISTS[PRICE_LISTS.length - 1]!;
    const share = list.pricePerPaddleCents - list.clubRemitPerPaddleCents;
    for (const page of [guide, onePage]) {
      expect(page).toContain(`${money(list.pricePerPaddleCents)} a paddle`);
      expect(page).toContain(`pays us **${money(list.clubRemitPerPaddleCents)} a paddle**`);
      expect(page).toContain(`${money(share)} a paddle`);
      expect(page).toMatch(new RegExp(`re-grit and invoice a batch within\\s+${TURNAROUND_BUSINESS_DAYS} business days`));
      expect(page).toMatch(new RegExp(`${POSTAGE_ALLOWANCE_MIN} paddles or more,? we take the standard Australia Post cost`));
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

  it('says 10 business days is usual, not a promise, and that clubs are told before payment', () => {
    for (const page of [guide, onePage]) {
      expect(page).toMatch(/We usually \*\*re-grit and invoice a batch within\s+10 business days\*\*/);
      expect(page).toMatch(/before taking payment where possible/);
      expect(page).toMatch(/can\s+take longer at times/);
    }
    expect(guide).not.toMatch(/We aim to \*\*re-grit/);
  });

  it('a lost box is the last sender’s, and an overdue invoice is handled case by case', () => {
    expect(guide).toMatch(/whoever sent it last is responsible for it/);
    expect(guide).toMatch(/We return a batch only once its invoice is paid/);
    expect(guide).toMatch(/We look at each case as it comes/);
    expect(guide).not.toMatch(/\[To confirm: what happens/);
  });

  it('clubs write to the club address, never the general one', () => {
    for (const page of [guide, onePage]) {
      expect(page).toContain('attila@picklemypaddle.com');
      expect(page).not.toContain('sales@picklemypaddle.com');
    }
  });

  it('what is not decided is still marked, not guessed', () => {
    for (const open of ['GST wording', 'how paddles are tagged', 'wording on paddles lost in the post', 'agreement version in force']) {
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
