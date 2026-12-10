/**
 * SCRUM-124: the admin Documents list: every receipt, invoice and credit note ever issued, searched, filtered,
 * sorted and paged in the database, so no document is out of reach however many there are (the old list
 * stopped at 500 with no warning).
 *
 * Everything the reader chooses is in the address (no script), and a bad value falls back to the default
 * rather than an error. Sort keys and directions come from fixed lists, never from the address text, and the
 * search is a plain substring match (`position`), so `%` and `_` in it mean themselves. The documents are only
 * read: an issued document is a frozen snapshot and is never touched.
 */
import type { Queryable } from '../db/db.js';
import { ROWS_CHOICES } from '../admin/table.js';
import type { DocumentKind } from './documents.js';

export const DOC_KINDS = ['receipt', 'invoice', 'credit_note'] as const satisfies readonly DocumentKind[];
export const DOC_SORT_KEYS = ['number', 'kind', 'issued', 'reference', 'total', 'gst'] as const;
export type DocSortKey = (typeof DOC_SORT_KEYS)[number];
export const MAX_DOC_SEARCH = 100;
/** An accountant scans more rows than the Orders page's reader does (decided 10 Dec 2026). */
export const DEFAULT_DOC_SIZE = 25;

export interface DocListQuery {
  /** The kinds shown, in the order of DOC_KINDS. */
  kinds: DocumentKind[];
  search: string;
  /** Dates of issue, YYYY-MM-DD, both ends included; null when not set (or not a real date). */
  from: string | null;
  to: string | null;
  sort: DocSortKey;
  dir: 'asc' | 'desc';
  size: (typeof ROWS_CHOICES)[number];
  page: number;
}

export const DEFAULT_DOC_QUERY: DocListQuery = { kinds: [...DOC_KINDS], search: '', from: null, to: null, sort: 'issued', dir: 'desc', size: DEFAULT_DOC_SIZE, page: 1 };

/** The address's parameter for each kind's box. */
export const KIND_PARAM: Record<DocumentKind, string> = { receipt: 'receipt', invoice: 'invoice', credit_note: 'credit' };

const realDate = (v: string | undefined): string | null => {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const [y, m, d] = v.split('-').map(Number) as [number, number, number];
  const at = new Date(Date.UTC(y, m - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? v : null;
};

/**
 * Reads the list's options from the query string. The kind boxes are only read when the form was sent
 * (`f=1`), so a plain link shows every kind and unticking all of them really shows none.
 */
export function parseDocListQuery(get: (name: string) => string | undefined): DocListQuery {
  const form = get('f') === '1';
  const raw = get('sort');
  const sort: DocSortKey = (DOC_SORT_KEYS as readonly string[]).includes(raw ?? '') ? (raw as DocSortKey) : DEFAULT_DOC_QUERY.sort;
  const size = Number(get('size'));
  const page = Number(get('page'));
  return {
    kinds: form ? DOC_KINDS.filter((k) => get(KIND_PARAM[k]) === '1') : [...DOC_KINDS],
    // Postgres text can't hold a NUL.
    search: (get('q') ?? '').replace(/\u0000/g, '').trim().slice(0, MAX_DOC_SEARCH),
    from: realDate(get('from')),
    to: realDate(get('to')),
    sort,
    // Dates read newest first; everything else smallest or A to Z first, unless the link says otherwise.
    dir: get('dir') === 'asc' ? 'asc' : get('dir') === 'desc' ? 'desc' : sort === 'issued' ? 'desc' : 'asc',
    size: (ROWS_CHOICES as readonly number[]).includes(size) ? (size as DocListQuery['size']) : DEFAULT_DOC_QUERY.size,
    page: Number.isInteger(page) && page >= 1 ? page : 1,
  };
}

/** The query string for a link or form, leaving out the defaults. */
export function docListQueryString(q: DocListQuery, change: Partial<DocListQuery> = {}): string {
  const v = { ...q, ...change };
  const p = new URLSearchParams();
  if (v.kinds.length !== DOC_KINDS.length) {
    p.set('f', '1');
    for (const k of DOC_KINDS) if (v.kinds.includes(k)) p.set(KIND_PARAM[k], '1');
  }
  if (v.search) p.set('q', v.search);
  if (v.from) p.set('from', v.from);
  if (v.to) p.set('to', v.to);
  if (v.sort !== DEFAULT_DOC_QUERY.sort || v.dir !== DEFAULT_DOC_QUERY.dir) {
    p.set('sort', v.sort);
    p.set('dir', v.dir);
  }
  if (v.size !== DEFAULT_DOC_QUERY.size) p.set('size', String(v.size));
  if (v.page !== 1) p.set('page', String(v.page));
  return p.toString();
}

export function docListHref(q: DocListQuery, change: Partial<DocListQuery> = {}): string {
  const s = docListQueryString(q, change);
  return `/admin/documents${s ? `?${s}` : ''}`;
}

/** A search, a kind box unticked or a date set: what separates "no documents yet" from "none match". */
export const isFiltered = (q: DocListQuery): boolean => q.kinds.length !== DOC_KINDS.length || q.search !== '' || q.from !== null || q.to !== null;
/** A "from" date after the "to" date can match nothing. */
export const isReversedRange = (q: DocListQuery): boolean => q.from !== null && q.to !== null && q.from > q.to;

export interface ListedDocument {
  number: string;
  kind: DocumentKind;
  issuedOn: string;
  totalCents: number;
  gstCents: number;
  /** The order's or club batch's reference. */
  reference: string | null;
  /** For a credit note: the number of the document it credits. */
  refersTo: string | null;
  /** The buyer's name as issued; null once the order's customer was erased (the document itself is unchanged). */
  buyer: string | null;
  erased: boolean;
}

export interface DocumentPage {
  rows: ListedDocument[];
  total: number;
  page: number;
  pages: number;
}

const DIRECTION = { asc: 'ASC', desc: 'DESC' } as const;
// Each key's ordering, from this fixed list only. Numbers sort by their digits within their own sequence (receipts and
// invoices share PMP-INV, credit notes are PMP-CN), so 9999 comes before 10000.
const ORDER_BY: Record<DocSortKey, (d: 'ASC' | 'DESC') => string> = {
  number: (d) => `(d.number LIKE 'PMP-CN-%') ${d}, (substring(d.number from '[0-9]+$'))::bigint ${d}`,
  kind: (d) => `d.kind ${d}`,
  issued: (d) => `d.issued_at ${d}`,
  reference: (d) => `COALESCE(o.reference, b.reference) ${d} NULLS LAST`,
  // As the page shows it: a credit note is a minus.
  total: (d) => `(CASE WHEN d.kind = 'credit_note' THEN -d.total_cents ELSE d.total_cents END) ${d}`,
  gst: (d) => `d.gst_cents ${d}`,
};

const FROM = `FROM documents d
       LEFT JOIN orders o ON o.id = d.order_id
       LEFT JOIN batches b ON b.id = d.batch_id
       LEFT JOIN documents r ON r.id = d.refers_to`;

/** The buyer's name as issued, lower case, runs of spaces as one. */
const BUYER = `regexp_replace(lower(COALESCE(d.snapshot::jsonb -> 'buyer' ->> 'name', '')), '\\s+', ' ', 'g')`;

export async function searchDocuments(q: Queryable, query: DocListQuery): Promise<DocumentPage> {
  const needle = query.search.replace(/\s+/g, ' ').trim();
  const where = `WHERE NOT COALESCE(o.is_smoke, false)
        AND d.kind = ANY($1::text[])
        AND ($2::date IS NULL OR d.issued_on >= $2::date)
        AND ($3::date IS NULL OR d.issued_on <= $3::date)
        AND ($4::text = ''
             OR position(lower($4::text) IN lower(d.number)) > 0
             OR position(lower($4::text) IN lower(COALESCE(o.reference, b.reference, ''))) > 0
             -- A customer who was erased is never found by name (the document still carries it, as issued).
             OR (o.erased_at IS NULL AND position(lower($4::text) IN ${BUYER}) > 0))`;
  const params = [query.kinds, query.from, query.to, needle];
  const { rows: counted } = await q.query<{ n: number }>(`SELECT count(*)::int AS n ${FROM} ${where}`, params);
  const total = Number(counted[0]?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / query.size));
  const page = Math.min(query.page, pages);
  const dir = DIRECTION[query.dir];
  const { rows } = await q.query<{
    number: string; kind: DocumentKind; issued_on: string; total_cents: number; gst_cents: number; reference: string | null; refers_to: string | null; buyer: string | null; erased: boolean;
  }>(
    `SELECT d.number, d.kind, d.issued_on::text AS issued_on, d.total_cents, d.gst_cents, COALESCE(o.reference, b.reference) AS reference, r.number AS refers_to,
            (o.erased_at IS NOT NULL) AS erased, CASE WHEN o.erased_at IS NULL THEN d.snapshot::jsonb -> 'buyer' ->> 'name' END AS buyer
       ${FROM} ${where}
      ORDER BY ${ORDER_BY[query.sort](dir)}, d.issued_at DESC, d.id DESC
      LIMIT $5 OFFSET $6`,
    [...params, query.size, (page - 1) * query.size],
  );
  return {
    rows: rows.map((r) => ({
      number: r.number, kind: r.kind, issuedOn: r.issued_on, totalCents: Number(r.total_cents), gstCents: Number(r.gst_cents),
      reference: r.reference, refersTo: r.refers_to, buyer: r.buyer, erased: r.erased === true,
    })),
    total, page, pages,
  };
}
