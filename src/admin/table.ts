/**
 * SCRUM-124: the one table pattern for admin lists, shared by the Orders page, the Documents page and the
 * club page's tables (it was the Orders page's pager and sortable headings, and the club page's scroll box,
 * pager and Rows form, in two copies).
 *
 * A table sits in a box that scrolls both ways (focusable, so a keyboard can scroll it too); its pager and
 * a "Rows" choice sit underneath. Everything is plain links and a GET form, so it works without script and
 * the state (page, rows, sort, filters) is in the address. Filters and a search, where a page has them,
 * are a form above the table that the page builds itself.
 */
import { html, type Html } from './html.js';

/** Rows a page can show, the same everywhere; each page picks its own default. */
export const ROWS_CHOICES = [3, 10, 25, 50, 100] as const;

export interface Shown {
  page: number;
  pages: number;
}

/** One page of rows; a page past the end shows the last page. */
export function pageOf<T>(rows: readonly T[], size: number, page: number): { rows: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(page, pages);
  return { rows: rows.slice((p - 1) * size, p * size), page: p, pages };
}

/** The page numbers a pager lists: all of them up to 9 pages, else the first, the last and two either side of this one. */
export function pageNumbers(shown: Shown): number[] {
  return Array.from({ length: shown.pages }, (_, i) => i + 1).filter((n) => shown.pages <= 9 || n === 1 || n === shown.pages || Math.abs(n - shown.page) <= 2);
}

/** A sortable column heading: a link that sorts by it, or reverses the sort when it is the current one. */
export function sortHead(o: { label: string; active: boolean; dir: 'asc' | 'desc'; href: string; className?: string }): Html {
  return html`<th scope="col"${o.className ? html` class="${o.className}"` : ''}${o.active ? html` aria-sort="${o.dir === 'asc' ? 'ascending' : 'descending'}"` : ''}><a href="${o.href}">${o.label}${
    o.active ? (o.dir === 'asc' ? ' ▲' : ' ▼') : ''
  }</a></th>`;
}

export interface TableBlock {
  /** Names the scroll box, the pager and the Rows choice for screen readers. */
  label: string;
  /** Test ids: `<id>-scroll` for the box, and the Rows select's own (default `<id>-rows`). */
  id: string;
  rowsTestId?: string;
  table: Html;
  shown: Shown;
  total: number;
  /** The address of page n, keeping everything else the page's address carries. */
  pageHref: (n: number) => string;
  rows: {
    /** Where the Rows form goes (GET), with its anchor. */
    action: string;
    /** The select's name, and the rows now shown. */
    name: string;
    value: number;
    /** Hidden fields that keep the rest of the page's state when Rows is changed (never the page: it starts again at 1). */
    hidden: Html;
    choices?: readonly number[];
  };
}

/** The table in its scroll box, with its pager and Rows choice underneath. */
export function tableBlock(o: TableBlock): Html {
  const { shown } = o;
  const pageLink = (n: number, text: string = String(n)) =>
    n === shown.page ? html`<li><span aria-current="page">${text}</span></li>` : html`<li><a href="${o.pageHref(n)}">${text}</a></li>`;
  return html`<div class="scroll" role="region" aria-label="${o.label}" tabindex="0" data-testid="${o.id}-scroll">${o.table}</div>
<div class="table-foot">
<nav class="pager" aria-label="${o.label}: pages"><p class="small">Page ${shown.page} of ${shown.pages} · ${o.total} ${o.total === 1 ? 'row' : 'rows'}</p>
${shown.pages > 1 ? html`<ul>${shown.page > 1 ? pageLink(shown.page - 1, 'Previous') : ''}${pageNumbers(shown).map((n) => pageLink(n))}${shown.page < shown.pages ? pageLink(shown.page + 1, 'Next') : ''}</ul>` : ''}</nav>
<form class="list-options" method="get" action="${o.rows.action}">${o.rows.hidden}
  <label>Rows <select name="${o.rows.name}" aria-label="${o.label}: rows per page" data-testid="${o.rowsTestId ?? `${o.id}-rows`}">${(o.rows.choices ?? ROWS_CHOICES).map((n) => html`<option value="${n}"${n === o.rows.value ? ' selected' : ''}>${n}</option>`)}</select></label>
  <button type="submit" class="secondary">Show</button>
</form>
</div>`;
}

/** Hidden inputs for every pair in a query string, minus the named ones (so a form keeps what an address carries). */
export function hiddenFromQuery(query: string, except: readonly string[] = []): Html {
  const out: Html[] = [];
  for (const [k, v] of new URLSearchParams(query)) if (!except.includes(k)) out.push(html`<input type="hidden" name="${k}" value="${v}">`);
  return html`${out}`;
}
