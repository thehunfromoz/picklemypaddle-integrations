/**
 * The admin's Documentation section (SCRUM-121): the guides in `docs/`, rendered to HTML at build
 * time (src/docs/build.ts) and shown here. The admin sees every guide; the customer site shows only
 * the customer ones. The pages are Markdown-rendered HTML from this repository, never user input.
 */
import type { DocGuide } from '../docs/build.js';
import { DOCS_BASE, INDEX_SLUG } from '../docs/build.js';
import { html, raw } from './html.js';
import { layout, type PageContext } from './pages.js';

const audienceBadge = (g: DocGuide) =>
  g.audience === 'customer'
    ? html`<span class="badge sent" title="Customers read this on the website as well">Customers see this too</span>`
    : html`<span class="badge" title="Only the admin can read this">Admin only</span>`;

const pageHref = (guide: string, slug: string) => (slug === INDEX_SLUG ? `${DOCS_BASE}/${guide}` : `${DOCS_BASE}/${guide}/${slug}`);

export function docsIndexPage(ctx: PageContext, guides: readonly DocGuide[] | null): string {
  if (!guides) {
    return layout(ctx, 'Documentation', html`<h1>Documentation</h1><p class="empty">The documentation isn’t built into this copy of the service.</p>`);
  }
  return layout(
    ctx,
    'Documentation',
    html`<h1>Documentation</h1>
<p class="small">Guides for running PickleMyPaddle. Customers read the ones marked “Customers see this too” on the website.</p>
${guides.map(
  (g) => html`<section class="guide" data-testid="guide-${g.id}">
<h2><a href="${DOCS_BASE}/${g.id}">${g.title}</a> ${audienceBadge(g)}</h2>
<ul class="docs-pages">${g.pages
    .filter((p) => p.slug !== INDEX_SLUG)
    .map((p) => html`<li><a href="${pageHref(g.id, p.slug)}">${p.title}</a></li>`)}</ul>
</section>`,
)}`,
  );
}

export function docsPage(ctx: PageContext, guide: DocGuide, slug: string, fragment: string): string {
  const title = guide.pages.find((p) => p.slug === slug)?.title ?? guide.title;
  return layout(
    ctx,
    title,
    html`<p><a href="${DOCS_BASE}">← Documentation</a></p>
<nav class="docs-nav" aria-label="${guide.title}">
  <p class="small"><strong>${guide.title}</strong> ${audienceBadge(guide)}</p>
  <ul>${guide.pages.map((p) => html`<li><a href="${pageHref(guide.id, p.slug)}"${p.slug === slug ? html` aria-current="page"` : ''}>${p.slug === INDEX_SLUG ? 'Contents' : p.title}</a></li>`)}</ul>
</nav>
<article class="docs" data-testid="doc-page">${raw(fragment)}</article>`,
  );
}

export const docsNotFoundPage = (ctx: PageContext) =>
  layout(ctx, 'Not found', html`<p><a href="${DOCS_BASE}">← Documentation</a></p><h1>Not found</h1><p>There is no such page.</p>`);
