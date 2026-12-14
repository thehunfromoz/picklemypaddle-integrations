/**
 * SCRUM-121: the documentation is Markdown in docs/, rendered to HTML at build time, and the admin has
 * a Documentation section for it. Customers' copy lives on the site (its own tests).
 *
 * AC1: every guide in docs/ builds, and a broken link, image or #heading fails the build.
 * AC2: a guide is admin-only unless its index says it is for customers; a new folder is a new guide.
 * AC3: the admin menu has Documentation on every page, and the section lists every guide.
 * AC4: guide pages and images are served to the admin, and only the admin; unknown names are 404.
 * AC5: documents are Markdown only: raw HTML is shown as text, never run.
 * AC6: the running service never loads the build code or the Markdown library (the image has neither).
 */
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildDocs } from '../src/docs/build.js';
import { loadDocs, type DocsSource } from '../src/docs/source.js';
import { makeAdmin } from './helpers/admin.js';
import { makeApp, type TestApp } from './helpers/app.js';

const roots: string[] = [];
const scratch = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pmp-docs-'));
  roots.push(dir);
  return dir;
};
afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

/** A fixture docs folder: { 'guide/page.md': text, 'guide/images/x.png': text }. */
async function fixture(files: Record<string, string>): Promise<{ src: string; out: string }> {
  const src = await scratch();
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(src, file)), { recursive: true });
    await writeFile(path.join(src, file), text);
  }
  return { src, out: path.join(await scratch(), 'guides') };
}

const REAL_DOCS = path.resolve('docs');
let real: { out: string; docs: DocsSource };
beforeAll(async () => {
  const out = path.join(await scratch(), 'guides');
  await buildDocs(REAL_DOCS, out);
  real = { out, docs: loadDocs(out)! };
});

describe('AC1: the real documentation builds', () => {
  it('has the customer guide and the admin handbook, each with an index and pages, and no broken link, image or #heading', () => {
    const guides = real.docs.guides();
    expect(guides.map((g) => g.id)).toEqual(['admin-handbook', 'customer-guide']);
    for (const g of guides) {
      expect(g.pages[0]!.slug).toBe('index');
      expect(g.pages.length).toBeGreaterThan(1);
    }
    expect(real.docs.guide('admin-handbook')!.pages.map((p) => p.slug)).toEqual([
      'index', 'clubs-troubleshooting', 'clubs', 'direct-order', 'hubspot', 'ledger', 'payments', 'privacy', 'routine', 'settings', 'signing-in', 'something-wrong', 'troubleshooting',
    ]);
  });

  it('turns links between pages and guides into admin addresses, and keeps #heading anchors that exist', () => {
    const order = real.docs.page('admin-handbook', 'direct-order')!;
    expect(order).toContain('href="/admin/docs/admin-handbook/troubleshooting#a-payment-wasnt-applied"');
    expect(order).toContain('href="/admin/docs/customer-guide/your-order"');
    expect(real.docs.page('admin-handbook', 'troubleshooting')!).toContain('id="a-payment-wasnt-applied"');
    expect(order).toContain('src="/admin/docs/admin-handbook/images/01-orders-waiting.png"');
  });

  it('fails, naming each problem, on a link to a missing page, a missing image, or a #heading that is not there', async () => {
    const f = await fixture({
      'g/index.md': '# G\n\n[a](nope.md) ![x](images/missing.png)\n\n[b](other.md#no-such-heading)\n',
      'g/other.md': '# Other\n\n## Real heading\n',
    });
    const err = await buildDocs(f.src, f.out).then(() => null, (e: Error) => e);
    expect(err?.message).toContain('g/index.md: link "nope.md" points at a page that doesn\'t exist');
    expect(err?.message).toContain('image "images/missing.png"');
    expect(err?.message).toContain('the link to "#no-such-heading" has no such heading');
  });
});

describe('AC2: who a guide is for', () => {
  it('is admin-only unless the guide’s index says customer', () => {
    expect(real.docs.guide('customer-guide')!.audience).toBe('customer');
    expect(real.docs.guide('admin-handbook')!.audience).toBe('admin');
  });

  it('treats a new folder with an index.md as a new admin-only guide, with no code change (SCRUM-44)', async () => {
    const f = await fixture({
      'deployment/index.md': '# Deployment\n',
      'deployment/runbook.md': '# Run-sheet\n',
      'faq/index.md': '# Questions\n\n<!-- audience: customer -->\n',
      'notes/readme.md': '# not a guide: no index.md\n',
    });
    const manifest = await buildDocs(f.src, f.out);
    expect(manifest.guides.map((g) => [g.id, g.audience, g.pages.map((p) => p.slug)])).toEqual([
      ['deployment', 'admin', ['index', 'runbook']],
      ['faq', 'customer', ['index']],
    ]);
    // The marker is a hidden comment: it never shows in the page.
    expect(await readFile(path.join(f.out, 'faq', 'index.html'), 'utf8')).not.toContain('audience');
  });
});

describe('AC5: Markdown only', () => {
  it('shows raw HTML as text instead of running it', async () => {
    const f = await fixture({ 'g/index.md': '# G\n\n<script>alert(1)</script>\n\nA <b>word</b> and <img src=x onerror=alert(1)>\n' });
    await buildDocs(f.src, f.out);
    const out = await readFile(path.join(f.out, 'g', 'index.html'), 'utf8');
    expect(out).not.toMatch(/<script|<b>|<img src=x/);
    expect(out).toContain('&lt;script&gt;');
  });
});

describe('AC3 and AC4: the admin Documentation section', () => {
  let t: TestApp;
  afterEach(async () => {
    await t?.close();
  });

  it('puts Documentation in the ☰ menu on every page', async () => {
    t = await makeApp();
    const a = await makeAdmin(t, { docs: real.docs });
    for (const path of ['/admin/orders', '/admin/docs', '/admin/docs/admin-handbook']) {
      const body = await (await a.get(path)).text();
      expect(body, path).toContain('<a href="/admin/docs">Documentation</a>');
    }
  });

  it('lists every guide, saying which ones customers also see, with each page linked', async () => {
    t = await makeApp();
    const a = await makeAdmin(t, { docs: real.docs });
    const res = await a.get('/admin/docs');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('data-testid="guide-customer-guide"');
    expect(body).toContain('data-testid="guide-admin-handbook"');
    expect(body).toContain('Customers see this too');
    expect(body).toContain('Admin only');
    expect(body).toContain('<a href="/admin/docs/admin-handbook/troubleshooting">Troubleshooting: direct orders</a>');
  });

  it('shows a guide’s index and its pages, with the guide’s own pages as a sub-menu', async () => {
    t = await makeApp();
    const a = await makeAdmin(t, { docs: real.docs });
    const index = await (await a.get('/admin/docs/admin-handbook')).text();
    expect(index).toContain('PickleMyPaddle admin handbook');
    const page = await a.get('/admin/docs/admin-handbook/troubleshooting');
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain('data-testid="doc-page"');
    expect(body).toContain('Troubleshooting: direct orders');
    expect(body).toContain('<a href="/admin/docs/admin-handbook/direct-order">');
    expect(body).toContain('aria-current="page"');
  });

  it('serves a guide’s images as images, to the admin only', async () => {
    t = await makeApp();
    const a = await makeAdmin(t, { docs: real.docs });
    const img = await a.get('/admin/docs/customer-guide/images/03-status-accepted.png');
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect([...new Uint8Array(await img.arrayBuffer()).slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(img.headers.get('content-security-policy')).toContain("default-src 'none'");
  });

  it('refuses without a Tailscale identity, or from a login that isn’t allowed (403)', async () => {
    t = await makeApp();
    const a = await makeAdmin(t, { docs: real.docs });
    for (const p of ['/admin/docs', '/admin/docs/admin-handbook/troubleshooting', '/admin/docs/customer-guide/images/03-status-accepted.png']) {
      expect((await a.get(p, { Host: 'x.example' })).status, p).toBe(403);
      expect((await a.get(p, a.identity('someone@example.com'))).status, p).toBe(403);
    }
  });

  it('answers 404 for a guide, page or image that doesn’t exist, and never reads a path from the URL', async () => {
    t = await makeApp();
    const a = await makeAdmin(t, { docs: real.docs });
    for (const p of [
      '/admin/docs/nope',
      '/admin/docs/admin-handbook/nope',
      '/admin/docs/admin-handbook/images/nope.png',
      '/admin/docs/admin-handbook/images/..%2F..%2Fmanifest.json',
      '/admin/docs/..%2F..%2Fpackage.json',
      '/admin/docs/admin-handbook/..%2Findex',
      '/admin/docs/admin-handbook/images/manifest.json',
    ]) {
      expect((await a.get(p)).status, p).toBe(404);
    }
  });

  it('says so, rather than failing, when the documentation was not built into this copy', async () => {
    t = await makeApp();
    const a = await makeAdmin(t, { docs: null });
    const res = await a.get('/admin/docs');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('isn’t built into this copy');
    expect((await a.get('/admin/docs/admin-handbook')).status).toBe(404);
  });
});

describe('AC6: the service does not need the Markdown library', () => {
  /** Every module `entry` loads at run time: its relative imports, followed, ignoring `import type`. */
  function runtimeImports(entry: string, seen = new Set<string>(), bare = new Set<string>()) {
    if (seen.has(entry)) return { seen, bare };
    seen.add(entry);
    const source = readFileSync(entry, 'utf8');
    for (const m of source.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?\sfrom\s+'([^']+)'|^\s*import\s+'([^']+)'|import\(\s*'([^']+)'\s*\)/gm)) {
      const spec = m[1] ?? m[2] ?? m[3]!;
      if (spec.startsWith('.')) runtimeImports(path.resolve(path.dirname(entry), spec.replace(/\.js$/, '.ts')), seen, bare);
      else if (!spec.startsWith('node:')) bare.add(spec);
    }
    return { seen, bare };
  }

  it('server.ts reaches neither src/docs/build.ts nor marked, directly or through any module it imports', () => {
    const { seen, bare } = runtimeImports(path.resolve('src/server.ts'));
    expect([...seen].map((f) => path.relative(path.resolve('src'), f))).toContain('docs/source.ts');
    expect([...seen].map((f) => path.relative(path.resolve('src'), f))).not.toContain('docs/build.ts');
    expect([...bare].filter((b) => b.startsWith('marked'))).toEqual([]);
  });
});
