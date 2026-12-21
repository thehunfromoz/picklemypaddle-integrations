/**
 * SCRUM-133: the image scan's accepted findings (.trivyignore) can't be forgotten.
 * Every entry is a CVE with an expiry date no more than 100 days after the day it was accepted,
 * and the file explains each one.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const text = readFileSync('.trivyignore', 'utf8');
const entries = text.split('\n').filter((l) => l.trim() && !l.startsWith('#'));

describe('accepted image findings', () => {
  it('has only dated entries, each explained in the file', () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e, e).toMatch(/^CVE-\d{4}-\d{4,7} exp:\d{4}-\d{2}-\d{2}$/);
      const id = e.split(' ')[0]!;
      expect(text.split('\n').filter((l) => l.startsWith('#') && l.includes(`${id}:`)), `${id} is not explained`).not.toEqual([]);
    }
  });

  it('expires within 100 days of the day it was added, so it comes back for review', () => {
    const added = /Added (\d{1,2}) Dec 2026/.exec(text);
    expect(added, 'say when the file was added').not.toBeNull();
    const from = Date.UTC(2026, 11, Number(added![1]));
    for (const e of entries) {
      const exp = Date.parse(e.split('exp:')[1]!);
      expect((exp - from) / 86_400_000, e).toBeLessThanOrEqual(100);
    }
  });
});
