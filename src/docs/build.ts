/**
 * Documentation, build time (SCRUM-121): renders the Markdown in `docs/` to the static HTML the
 * admin serves at /admin/docs. Run by `pnpm build` (src/docs/build-cli.ts) and by the tests.
 * Nothing here runs in the service: it reads the finished files (src/docs/source.ts), so the Markdown
 * library is a development dependency only.
 *
 * Layout: `docs/<guide>/index.md` makes a guide, and every other `docs/<guide>/<page>.md` is a page of
 * it. A new folder with an index.md is a new guide, with no code change (SCRUM-44's documents arrive
 * this way). Images sit in `docs/<guide>/images/`.
 *
 * Who may read a guide: **admin only, unless its index.md says otherwise**, with an invisible line
 * `<!-- audience: customer -->`. The admin shows every guide; the customer site shows only the
 * customer ones (it keeps its own copy of those pages).
 *
 * Links between pages (`other.md`, `../other-guide/page.md#heading`) become admin addresses, and a
 * link or image that points at nothing fails the build, so a broken link can't ship.
 */
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Marked } from 'marked';
import { gfmHeadingId } from 'marked-gfm-heading-id';

export type Audience = 'customer' | 'admin';

export interface DocPage {
  slug: string;
  title: string;
}
export interface DocGuide {
  id: string;
  title: string;
  audience: Audience;
  /** The index page first, then the others by name. */
  pages: DocPage[];
}
export interface DocsManifest {
  guides: DocGuide[];
}

/** Where the admin serves documentation. Links in the rendered HTML start here. */
export const DOCS_BASE = '/admin/docs';
/** The page slug of a guide's index.md. */
export const INDEX_SLUG = 'index';

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpe?g|gif|webp)$/;
const AUDIENCE_RE = /<!--\s*audience:\s*(customer|admin)\s*-->/;
const COMMENT_RE = /<!--[\s\S]*?-->/g;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The text of the first `# ` heading. */
export function titleOf(markdown: string, fallback: string): string {
  const m = /^# +(.+?)\s*#*\s*$/m.exec(markdown.replace(COMMENT_RE, ''));
  return m?.[1]?.replace(/[*_`]/g, '').trim() || fallback;
}

interface Known {
  /** guide id → page slugs */
  pages: Map<string, Set<string>>;
  /** guide id → image file names */
  images: Map<string, Set<string>>;
}

/** Turns one page's Markdown into HTML, with its links and images pointed at the admin. */
function renderPage(markdown: string, guide: string, known: Known, where: string, problems: string[]): string {
  const md = new Marked(gfmHeadingId(), {
    renderer: {
      // Raw HTML in a document is shown as text, never run: documents are Markdown only.
      html: (token) => escape(token.text),
      link(token) {
        const text = this.parser.parseInline(token.tokens);
        const href = resolveLink(token.href, guide, known, where, problems);
        const title = token.title ? ` title="${escape(token.title)}"` : '';
        const external = /^https?:\/\//i.test(href) ? ' rel="noopener noreferrer"' : '';
        return `<a href="${escape(href)}"${title}${external}>${text}</a>`;
      },
      image(token) {
        const src = resolveImage(token.href, guide, known, where, problems);
        return `<img src="${escape(src)}" alt="${escape(token.text)}" loading="lazy">`;
      },
    },
  });
  return md.parse(markdown.replace(COMMENT_RE, ''), { async: false });
}

function resolveLink(href: string, guide: string, known: Known, where: string, problems: string[]): string {
  if (/^(https?:|mailto:)/i.test(href) || href.startsWith('#')) return href;
  const m = /^((?:\.\.\/([a-z0-9-]+)\/)|(?:\.\/)?)([a-z0-9-]+)\.md(#[\w-]*)?$/.exec(href);
  if (!m) {
    problems.push(`${where}: link "${href}" is not an http(s) link, a #heading, or a relative .md page`);
    return href;
  }
  const targetGuide = m[2] ?? guide;
  const slug = m[3]!;
  if (!known.pages.get(targetGuide)?.has(slug)) {
    problems.push(`${where}: link "${href}" points at a page that doesn't exist`);
    return href;
  }
  return `${DOCS_BASE}/${targetGuide}${slug === INDEX_SLUG ? '' : `/${slug}`}${m[4] ?? ''}`;
}

function resolveImage(href: string, guide: string, known: Known, where: string, problems: string[]): string {
  const m = /^images\/([^/]+)$/.exec(href);
  if (!m || !IMAGE_RE.test(m[1]!) || !known.images.get(guide)?.has(m[1]!)) {
    problems.push(`${where}: image "${href}" isn't a file in this guide's images folder`);
    return href;
  }
  return `${DOCS_BASE}/${guide}/images/${m[1]}`;
}

/** The ids every heading in rendered HTML ends up with, to check #links. */
const idsIn = (htmlText: string) => new Set([...htmlText.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!));

/**
 * Renders every guide under `srcDir` into `outDir` (emptied first): `<guide>/<page>.html` (a fragment),
 * `<guide>/images/*` and `manifest.json`. Throws, naming every problem, if any link or image is broken.
 */
export async function buildDocs(srcDir: string, outDir: string): Promise<DocsManifest> {
  const problems: string[] = [];
  const entries = (await readdir(srcDir, { withFileTypes: true })).filter((e) => e.isDirectory() && existsSync(path.join(srcDir, e.name, 'index.md')));
  const guideIds = entries.map((e) => e.name).sort();
  for (const id of guideIds) if (!NAME_RE.test(id)) problems.push(`${id}: guide folders are lower-case letters, digits and dashes`);

  const sources = new Map<string, Map<string, string>>(); // guide → slug → markdown
  const known: Known = { pages: new Map(), images: new Map() };
  for (const id of guideIds) {
    const pages = new Map<string, string>();
    for (const file of (await readdir(path.join(srcDir, id))).filter((f) => f.endsWith('.md')).sort()) {
      const slug = file.slice(0, -3);
      if (!NAME_RE.test(slug)) problems.push(`${id}/${file}: page names are lower-case letters, digits and dashes`);
      pages.set(slug, await readFile(path.join(srcDir, id, file), 'utf8'));
    }
    sources.set(id, pages);
    known.pages.set(id, new Set(pages.keys()));
    const imagesDir = path.join(srcDir, id, 'images');
    known.images.set(id, new Set(existsSync(imagesDir) ? (await readdir(imagesDir)).filter((f) => IMAGE_RE.test(f)) : []));
  }

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const rendered = new Map<string, string>(); // "guide/slug" → html
  const guides: DocGuide[] = [];
  for (const id of guideIds) {
    const pages = sources.get(id)!;
    const index = pages.get(INDEX_SLUG)!;
    const audience: Audience = (AUDIENCE_RE.exec(index)?.[1] as Audience | undefined) ?? 'admin';
    const slugs = [INDEX_SLUG, ...[...pages.keys()].filter((s) => s !== INDEX_SLUG)];
    const list: DocPage[] = [];
    for (const slug of slugs) {
      const markdown = pages.get(slug)!;
      const out = renderPage(markdown, id, known, `${id}/${slug}.md`, problems);
      rendered.set(`${id}/${slug}`, out);
      list.push({ slug, title: titleOf(markdown, slug) });
      await mkdir(path.join(outDir, id), { recursive: true });
      await writeFile(path.join(outDir, id, `${slug}.html`), out);
    }
    guides.push({ id, title: titleOf(index, id), audience, pages: list });
    if (known.images.get(id)!.size) await cp(path.join(srcDir, id, 'images'), path.join(outDir, id, 'images'), { recursive: true });
  }

  // A #heading in a link to another page has to be a heading that page has.
  for (const [key, out] of rendered) {
    for (const m of out.matchAll(/href="([^"#]*)#([^"]+)"/g)) {
      const target = m[1] ? m[1].replace(`${DOCS_BASE}/`, '').split('/') : key.split('/');
      const [g, s = INDEX_SLUG] = target;
      const html = rendered.get(`${g}/${s}`);
      if (html && !idsIn(html).has(m[2]!)) problems.push(`${key}.md: the link to "#${m[2]}" has no such heading`);
    }
  }

  if (problems.length) throw new Error(`Documentation has broken links or images:\n- ${problems.join('\n- ')}`);
  const manifest: DocsManifest = { guides };
  await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
