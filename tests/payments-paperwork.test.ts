/**
 * SCRUM-87: what the privacy policy, the terms and the deletion runbook promise about payments and
 * reviews, kept true by tests.
 *
 *  - We never create a Stripe customer, for an order or a club invoice: Checkout gets the email
 *    only, so erasure has no Stripe customer object to delete (runbooks/deletion.md §4 in infra).
 *  - The review request (Posted back) and its one reminder never mention a launch offer, a reward
 *    or a free re-grit (decided 30 Oct 2026; testimonials from launch codes get a footnote on the
 *    site instead).
 */
import { describe, expect, it } from 'vitest';
import { checkoutParams } from '../src/payments/payments.js';
import { clubCheckoutParams } from '../src/clubs/payments.js';
import { formEncode } from '../src/payments/stripe.js';
import { render, sampleContext } from '../src/email/templates.js';

const NOW = new Date('2026-12-11T01:00:00Z');
const urls = { success: 'http://localhost:4321/order/paid?session_id={CHECKOUT_SESSION_ID}', cancel: 'http://localhost:4321/order/status' };

/** Every form field Stripe would receive, flattened (`customer_creation`, `customer`, `customer_update[…]`, …). */
const fieldsOf = (params: Parameters<typeof formEncode>[0]) => [...new URLSearchParams(formEncode(params)).keys()];

describe('no Stripe customer is ever created', () => {
  it('an order’s Checkout Session carries the email only', () => {
    const fields = fieldsOf(checkoutParams({
      id: '6f1c2d3e-0000-4000-8000-000000000001', reference: 'PMP-ABCDE', email: 'p@example.com', paddles: 1,
      subtotalCents: 6000, discountCents: 0, discountCode: null, postageCents: 1170, amountCents: 7170,
    }, urls, NOW));
    expect(fields).toContain('customer_email');
    expect(fields.filter((f) => /^customer(?!_email$)/.test(f))).toEqual([]);
  });

  it('a club invoice’s Checkout Session carries the billing email only', () => {
    const fields = fieldsOf(clubCheckoutParams({
      id: '7', number: 'PMP-INV-0007', batchId: '3', batchReference: 'CLB-ABCDE', billingEmail: 'club@example.com', balanceCents: 33000,
    }, urls, NOW));
    expect(fields).toContain('customer_email');
    expect(fields.filter((f) => /^customer(?!_email$)/.test(f))).toEqual([]);
  });
});

describe('the review request never mentions a reward', () => {
  const REWARD = /launch|reward|incentive|\bfree\b|discount|\bcode\b|in exchange|in return for/i;
  for (const name of ['posted_back', 'review_reminder'] as const) {
    for (const test of [true, false]) {
      it(`${name} (${test ? 'staging' : 'production'})`, () => {
        const e = render(name, sampleContext(name, test));
        for (const part of [e.subject, e.text, e.html]) expect(part).not.toMatch(REWARD);
      });
    }
  }
});
