/**
 * SCRUM-124: the Documents list's options: what the address can ask for, what a bad value falls back to,
 * and the links that carry it all. Pure functions; the page and the database are in documents-table.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_DOC_QUERY, docListHref, isFiltered, isReversedRange, parseDocListQuery, type DocListQuery } from '../src/documents/document-list.js';

const read = (qs: string) => {
  const p = new URLSearchParams(qs);
  return parseDocListQuery((name) => p.get(name) ?? undefined);
};

describe('reading the address (AC6)', () => {
  it('a plain link shows every kind, newest first, 25 a page', () => {
    expect(read('')).toEqual(DEFAULT_DOC_QUERY);
    expect(DEFAULT_DOC_QUERY).toMatchObject({ kinds: ['receipt', 'invoice', 'credit_note'], sort: 'issued', dir: 'desc', size: 25, page: 1 });
  });

  it('bad values fall back to the defaults, never an error', () => {
    expect(read("sort=drop%20table&dir=sideways&size=7&page=-2&from=2026-02-30&to=yesterday&q=")).toEqual(DEFAULT_DOC_QUERY);
    expect(read("sort=number'--&size=0&page=abc&dir=up")).toEqual(DEFAULT_DOC_QUERY);
    expect(read('page=1.5&size=25.5')).toEqual(DEFAULT_DOC_QUERY);
  });

  it('the kind boxes are read only when the form was sent, so unticking all shows none', () => {
    expect(read('receipt=1').kinds).toEqual(['receipt', 'invoice', 'credit_note']); // no f=1: a plain link
    expect(read('f=1&receipt=1&credit=1').kinds).toEqual(['receipt', 'credit_note']);
    expect(read('f=1').kinds).toEqual([]);
  });

  it('takes the rows choices of every admin table, including 3', () => {
    for (const n of [3, 10, 25, 50, 100]) expect(read(`size=${n}`).size).toBe(n);
    expect(read('size=5').size).toBe(25);
  });

  it('sorts dates newest first and everything else smallest or A to Z first, unless the link says', () => {
    expect(read('sort=issued')).toMatchObject({ sort: 'issued', dir: 'desc' });
    expect(read('sort=number')).toMatchObject({ sort: 'number', dir: 'asc' });
    expect(read('sort=total&dir=desc')).toMatchObject({ sort: 'total', dir: 'desc' });
    expect(read('sort=issued&dir=asc')).toMatchObject({ dir: 'asc' });
  });

  it('keeps real dates only, and the search trimmed to 100 characters', () => {
    expect(read('from=2026-12-01&to=2026-12-31')).toMatchObject({ from: '2026-12-01', to: '2026-12-31' });
    expect(read('from=2026-02-29').from).toBeNull(); // 2026 is not a leap year
    expect(read('from=2028-02-29').from).toBe('2028-02-29');
    expect(read('to=2026-1-5').to).toBeNull();
    expect(read(`q=${encodeURIComponent('  ' + 'x'.repeat(150))}`).search).toBe('x'.repeat(100));
  });
});

describe('links carry the state and leave out the defaults (AC6)', () => {
  const q = (over: Partial<DocListQuery> = {}): DocListQuery => ({ ...DEFAULT_DOC_QUERY, ...over });

  it('the default list is a bare address', () => {
    expect(docListHref(q())).toBe('/admin/documents');
  });

  it('every option survives a round trip', () => {
    const asked = q({ kinds: ['invoice', 'credit_note'], search: 'sam & co', from: '2026-11-01', to: '2026-11-30', sort: 'total', dir: 'desc', size: 50, page: 3 });
    expect(read(docListHref(asked).split('?')[1]!)).toEqual(asked);
    expect(read(docListHref(q({ kinds: [] })).split('?')[1]!)).toEqual(q({ kinds: [] }));
  });

  it('changes are applied on top, and the page is only written when it is not the first', () => {
    const base = q({ search: 'a', page: 4 });
    expect(docListHref(base, { page: 1 })).toBe('/admin/documents?q=a');
    expect(docListHref(base, { sort: 'number', dir: 'asc', page: 1 })).toBe('/admin/documents?q=a&sort=number&dir=asc');
  });
});

describe('what the page needs to know', () => {
  it('a search, a kind box unticked or a date means the list is filtered', () => {
    expect(isFiltered(DEFAULT_DOC_QUERY)).toBe(false);
    expect(isFiltered(read('q=x'))).toBe(true);
    expect(isFiltered(read('f=1&receipt=1'))).toBe(true);
    expect(isFiltered(read('from=2026-12-01'))).toBe(true);
    expect(isFiltered(read('sort=total&size=50&page=2'))).toBe(false);
  });

  it('a "from" after the "to" is reversed; equal days are not', () => {
    expect(isReversedRange(read('from=2026-12-02&to=2026-12-01'))).toBe(true);
    expect(isReversedRange(read('from=2026-12-01&to=2026-12-01'))).toBe(false);
    expect(isReversedRange(read('from=2026-12-02'))).toBe(false);
  });
});
