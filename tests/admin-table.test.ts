/**
 * SCRUM-124: the shared admin table pattern (src/admin/table.ts), on its own. The pages that use it
 * (Orders, Documents, the club page) have their own tests for what they put in it.
 */
import { describe, expect, it } from 'vitest';
import { html } from '../src/admin/html.js';
import { hiddenFromQuery, pageNumbers, pageOf, ROWS_CHOICES, sortHead, tableBlock } from '../src/admin/table.js';

describe('rows and pages', () => {
  it('offers the same Rows choices everywhere', () => {
    expect([...ROWS_CHOICES]).toEqual([3, 10, 25, 50, 100]);
  });

  it('pageOf slices a page, and a page past the end shows the last', () => {
    const list = Array.from({ length: 23 }, (_, i) => i);
    expect(pageOf(list, 10, 1)).toEqual({ rows: list.slice(0, 10), page: 1, pages: 3 });
    expect(pageOf(list, 10, 3)).toEqual({ rows: [20, 21, 22], page: 3, pages: 3 });
    expect(pageOf(list, 10, 99).page).toBe(3);
    expect(pageOf([], 10, 1)).toEqual({ rows: [], page: 1, pages: 1 });
  });

  it('lists every page number up to 9 pages, then the ends and two either side of this page', () => {
    expect(pageNumbers({ page: 1, pages: 1 })).toEqual([1]);
    expect(pageNumbers({ page: 5, pages: 9 })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(pageNumbers({ page: 1, pages: 21 })).toEqual([1, 2, 3, 21]);
    expect(pageNumbers({ page: 10, pages: 21 })).toEqual([1, 8, 9, 10, 11, 12, 21]);
    expect(pageNumbers({ page: 21, pages: 21 })).toEqual([1, 19, 20, 21]);
  });
});

describe('sortable headings', () => {
  it('link to the sort and say which way the current one runs', () => {
    expect(sortHead({ label: 'Total', active: false, dir: 'asc', href: '/x?sort=total' }).toString()).toBe('<th scope="col"><a href="/x?sort=total">Total</a></th>');
    expect(sortHead({ label: 'Total', active: true, dir: 'asc', href: '/x?dir=desc' }).toString()).toBe('<th scope="col" aria-sort="ascending"><a href="/x?dir=desc">Total ▲</a></th>');
    expect(sortHead({ label: 'Total', active: true, dir: 'desc', href: '/x?dir=asc' }).toString()).toContain('aria-sort="descending"');
  });
});

describe('the table block', () => {
  const block = (over: Partial<Parameters<typeof tableBlock>[0]> = {}) =>
    tableBlock({
      label: 'Things', id: 'things', table: html`<table></table>`, shown: { page: 2, pages: 3 }, total: 25,
      pageHref: (n) => `/things?page=${n}`,
      rows: { action: '/things', name: 'size', value: 10, hidden: hiddenFromQuery('q=a&b&sort=x') },
      ...over,
    }).toString();

  it('puts the table in a labelled, focusable box and says where the reader is', () => {
    const out = block();
    expect(out).toContain('<div class="scroll" role="region" aria-label="Things" tabindex="0" data-testid="things-scroll"><table></table></div>');
    expect(out).toContain('<nav class="pager" aria-label="Things: pages"><p class="small">Page 2 of 3 · 25 rows</p>');
    expect(out).toContain('<li><a href="/things?page=1">Previous</a></li>');
    expect(out).toContain('<li><span aria-current="page">2</span></li>');
    expect(out).toContain('<li><a href="/things?page=3">Next</a></li>');
  });

  it('has no page links for one page, and says "1 row" in the singular', () => {
    const out = block({ shown: { page: 1, pages: 1 }, total: 1 });
    expect(out).toContain('Page 1 of 1 · 1 row</p>');
    expect(out).not.toContain('<ul>');
  });

  it('gives the Rows choice its own test id, the page size now selected, and the fields that keep the rest of the state', () => {
    const out = block({ rowsTestId: 'page-size', rows: { action: '/things', name: 'size', value: 50, hidden: hiddenFromQuery('q=a%22b&sort=x&size=9', ['size']) } });
    expect(out).toContain('<form class="list-options" method="get" action="/things">');
    expect(out).toContain('<option value="50" selected>50</option>');
    expect(out).toContain('data-testid="page-size"');
    expect(out).toContain('<input type="hidden" name="q" value="a&quot;b">'); // escaped
    expect(out).toContain('<input type="hidden" name="sort" value="x">');
    expect(out).not.toContain('name="size" value="9"'); // the field being changed is left out
  });
});
