/**
 * SCRUM-113: the admin Orders page lists individual orders and club batches in one table, with a
 * who-filter, sorting on every column, paging and a search. Everything is in the URL (no script
 * needed); a bad value falls back to the default rather than an error. The rows are built and
 * sorted here, in plain functions, so each rule is tested on its own.
 */
import type { BatchStatus } from '../clubs/model.js';
import type { OrderStatus } from '../orders/model.js';
import type { ListedOrder } from './data.js';

/** A batch counts under the closest order status in the status filters (decided 8 Dec 2026). */
export const BATCH_UNDER: Record<BatchStatus, OrderStatus> = {
  expected: 'submitted', // SCRUM-96: a box the club says it has posted, not here yet
  collected: 'in_queue',
  invoiced: 'accepted',
  paid: 'paid',
  returned: 'completed',
  cancelled: 'withdrawn',
};

/**
 * The order status a batch counts under. A batch paid after it came back (the flow before SCRUM-102,
 * which kept its return date and stays Paid) is finished, so it counts under Completed. SCRUM-101: a
 * returned batch with money owing again after a refund counts with the invoiced ones until it is settled.
 */
export const batchUnder = (b: { status: BatchStatus; returnedOn: string | null; owing?: boolean }): OrderStatus =>
  b.status === 'returned' && b.owing ? BATCH_UNDER.invoiced : b.status === 'paid' && b.returnedOn !== null ? 'completed' : BATCH_UNDER[b.status];

export interface ListedBatch {
  reference: string;
  clubName: string;
  isTest: boolean;
  status: BatchStatus;
  createdAt: Date;
  statusChangedAt: Date;
  paddles: number;
  returnedOn: string | null;
  /** Paid and not back yet: waiting on Attila to return it. */
  awaitingReturn: boolean;
  /** SCRUM-116 UAT: written off in full with nothing paid (shown as Settled, not Paid). */
  settled?: boolean;
  /** Invoiced, past its due date, with something still owing. */
  invoiceOverdue: boolean;
  /** SCRUM-101: returned, with money owing again after a refund. */
  owing?: boolean;
}

export type ListRow =
  | { type: 'order'; reference: string; name: string; paddles: number; createdAt: Date; lastAction: Date; order: ListedOrder }
  | { type: 'batch'; reference: string; name: string; paddles: number; createdAt: Date; lastAction: Date; batch: ListedBatch };

export const SORT_KEYS = ['type', 'reference', 'name', 'paddles', 'status', 'created', 'last'] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export const PAGE_SIZES = [10, 25, 50, 100] as const;
export const MAX_SEARCH = 100;

export interface ListQuery {
  individuals: boolean;
  clubs: boolean;
  search: string;
  sort: SortKey;
  dir: 'asc' | 'desc';
  size: (typeof PAGE_SIZES)[number];
  page: number;
}

export const DEFAULT_QUERY: ListQuery = { individuals: true, clubs: true, search: '', sort: 'created', dir: 'desc', size: 10, page: 1 };

/**
 * Reads the list's options from the query string. The who-boxes are only read when the form was
 * sent (`f=1`), so a plain link shows both kinds and unticking both really shows neither.
 */
export function parseListQuery(get: (name: string) => string | undefined): ListQuery {
  const form = get('f') === '1';
  const raw = get('sort');
  const sort: SortKey = (SORT_KEYS as readonly string[]).includes(raw ?? '') ? (raw as SortKey) : DEFAULT_QUERY.sort;
  const size = Number(get('size'));
  const page = Number(get('page'));
  return {
    individuals: form ? get('ind') === '1' : true,
    clubs: form ? get('club') === '1' : true,
    search: (get('q') ?? '').trim().slice(0, MAX_SEARCH),
    sort,
    // Dates read newest first; everything else A to Z, unless the link says otherwise.
    dir: get('dir') === 'asc' ? 'asc' : get('dir') === 'desc' ? 'desc' : sort === 'created' || sort === 'last' ? 'desc' : 'asc',
    size: (PAGE_SIZES as readonly number[]).includes(size) ? (size as ListQuery['size']) : DEFAULT_QUERY.size,
    page: Number.isInteger(page) && page >= 1 ? page : 1,
  };
}

/** The query string for a list link, leaving out the defaults (status first, so links read well). */
export function listHref(status: string, q: ListQuery, change: Partial<ListQuery> = {}): string {
  const v = { ...q, ...change };
  const p = new URLSearchParams();
  p.set('status', status);
  if (!v.individuals || !v.clubs) {
    p.set('f', '1');
    if (v.individuals) p.set('ind', '1');
    if (v.clubs) p.set('club', '1');
  }
  if (v.search) p.set('q', v.search);
  if (v.sort !== DEFAULT_QUERY.sort || v.dir !== DEFAULT_QUERY.dir) {
    p.set('sort', v.sort);
    p.set('dir', v.dir);
  }
  if (v.size !== DEFAULT_QUERY.size) p.set('size', String(v.size));
  if (v.page !== 1) p.set('page', String(v.page));
  return `/admin/orders?${p.toString()}`;
}

export const orderRow = (o: ListedOrder): ListRow => ({
  type: 'order', reference: o.reference, name: o.name, paddles: o.paddles, createdAt: o.createdAt, lastAction: o.statusChangedAt, order: o,
});
export const batchRow = (b: ListedBatch): ListRow => ({
  type: 'batch', reference: b.reference, name: b.clubName, paddles: b.paddles, createdAt: b.createdAt, lastAction: b.statusChangedAt, batch: b,
});

/** Part or all of a reference, a customer's name or a club's name; case and spacing don't matter. */
export function matchesSearch(row: ListRow, search: string): boolean {
  const needle = search.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!needle) return true;
  return row.reference.toLowerCase().includes(needle) || row.name.toLowerCase().replace(/\s+/g, ' ').includes(needle);
}

const statusLabel = (r: ListRow, labels: { order: (s: OrderStatus) => string; batch: (s: BatchStatus) => string }) =>
  r.type === 'order' ? labels.order(r.order.status) : labels.batch(r.batch.status);

/** Sorts a copy; ties go newest first, then by reference, so the order never jumps between loads. */
export function sortRows(
  rows: readonly ListRow[],
  sort: SortKey,
  dir: 'asc' | 'desc',
  labels: { order: (s: OrderStatus) => string; batch: (s: BatchStatus) => string },
): ListRow[] {
  const text = (a: string, b: string) => a.localeCompare(b, 'en-AU', { sensitivity: 'base' });
  const by: Record<SortKey, (a: ListRow, b: ListRow) => number> = {
    type: (a, b) => text(a.type, b.type),
    reference: (a, b) => text(a.reference, b.reference),
    name: (a, b) => text(a.name, b.name),
    paddles: (a, b) => a.paddles - b.paddles,
    status: (a, b) => text(statusLabel(a, labels), statusLabel(b, labels)),
    created: (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    last: (a, b) => a.lastAction.getTime() - b.lastAction.getTime(),
  };
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => sign * by[sort](a, b) || b.createdAt.getTime() - a.createdAt.getTime() || text(a.reference, b.reference));
}

/** One page of rows; a page past the end shows the last page. */
export function pageOf<T>(rows: readonly T[], size: number, page: number): { rows: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(page, pages);
  return { rows: rows.slice((p - 1) * size, p * size), page: p, pages };
}
