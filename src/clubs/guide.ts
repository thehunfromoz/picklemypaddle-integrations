/**
 * The club guide for the club's private page (SCRUM-136).
 *
 * The pages are the built Markdown of docs/customer-guide (club-guide.md and club-one-page.md), held in
 * memory by src/docs/source.ts. Nothing else is ever served this way: the two names below are a fixed
 * list, so a club can't ask for the admin handbook or any other page. Links between the two pages are
 * rewritten from the admin's address to an in-page anchor; if anything else points into the admin, or the
 * HTML holds an image, a script or an event handler, the guide is not served at all.
 */
import { DOCS_BASE } from '../docs/types.js';
import type { DocsSource } from '../docs/source.js';

export const CLUB_GUIDE_ID = 'customer-guide';
export const CLUB_GUIDE_SLUGS = ['club-guide', 'club-one-page'] as const;

export interface ClubGuidePage {
  slug: string;
  title: string;
  html: string;
}

const UNSAFE = /<img|<script|<iframe|<object|<embed|<style|<svg|<form|<base|<meta|<link|<input|\son[a-z]+\s*=|javascript:|vbscript:|data:|style\s*=|href\s*=\s*["']?[^"'>]*&#/i;

export function clubGuidePages(docs: DocsSource | null | undefined): ClubGuidePage[] | null {
  const guide = docs?.guide(CLUB_GUIDE_ID);
  if (!docs || !guide) return null;
  const pages: ClubGuidePage[] = [];
  for (const slug of CLUB_GUIDE_SLUGS) {
    const meta = guide.pages.find((p) => p.slug === slug);
    const raw = docs.page(CLUB_GUIDE_ID, slug);
    if (!meta || raw === null) return null;
    let html = raw;
    for (const other of CLUB_GUIDE_SLUGS) html = html.replaceAll(`href="${DOCS_BASE}/${CLUB_GUIDE_ID}/${other}"`, `href="#guide-${other}"`);
    if (html.includes(DOCS_BASE) || html.includes('/admin') || UNSAFE.test(html)) return null;
    pages.push({ slug, title: meta.title, html });
  }
  return pages;
}
