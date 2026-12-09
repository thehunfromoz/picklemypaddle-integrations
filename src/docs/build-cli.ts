/**
 * `pnpm build` runs this after tsc: renders docs/ into dist/guides/ (SCRUM-121). Run from the
 * project root. Exits 1, naming the problems, if a link or image in the documentation is broken.
 */
import path from 'node:path';
import { buildDocs } from './build.js';

try {
  const manifest = await buildDocs(path.resolve('docs'), path.resolve('dist/guides'));
  const pages = manifest.guides.reduce((n, g) => n + g.pages.length, 0);
  console.log(`Documentation: ${manifest.guides.length} guides, ${pages} pages → dist/guides`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
