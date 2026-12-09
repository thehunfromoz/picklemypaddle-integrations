/**
 * Documentation, run time (SCRUM-121): the pages src/docs/build.ts rendered, held in memory.
 *
 * Everything is read once at start-up. A request never builds a file path from what it asked for: it
 * looks the guide, page or image up in these maps, so there is nothing to walk out of.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { DocGuide, DocsManifest } from './types.js';

export interface DocsSource {
  guides(): readonly DocGuide[];
  guide(id: string): DocGuide | null;
  /** A page's HTML fragment, or null if there is no such page. */
  page(guide: string, slug: string): string | null;
  /** An image's bytes, or null. */
  image(guide: string, file: string): { bytes: Buffer; type: string } | null;
}

const TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

/** The rendered documentation in `dir`, or null when it hasn't been built (for example `tsx` in development). */
export function loadDocs(dir: string): DocsSource | null {
  const manifestFile = path.join(dir, 'manifest.json');
  if (!existsSync(manifestFile)) return null;
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as DocsManifest;
  const pages = new Map<string, string>();
  const images = new Map<string, { bytes: Buffer; type: string }>();
  for (const g of manifest.guides) {
    for (const p of g.pages) pages.set(`${g.id}/${p.slug}`, readFileSync(path.join(dir, g.id, `${p.slug}.html`), 'utf8'));
    const imagesDir = path.join(dir, g.id, 'images');
    if (existsSync(imagesDir)) {
      for (const file of readdirSync(imagesDir)) {
        const type = TYPES[path.extname(file).toLowerCase()];
        if (type) images.set(`${g.id}/${file}`, { bytes: readFileSync(path.join(imagesDir, file)), type });
      }
    }
  }
  return {
    guides: () => manifest.guides,
    guide: (id) => manifest.guides.find((g) => g.id === id) ?? null,
    page: (guide, slug) => pages.get(`${guide}/${slug}`) ?? null,
    image: (guide, file) => images.get(`${guide}/${file}`) ?? null,
  };
}
