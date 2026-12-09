/**
 * Documentation shapes and constants shared by the build (src/docs/build.ts) and the running service
 * (src/docs/source.ts, src/admin/docs-pages.ts). Keep this file free of imports: the service must never
 * load build.ts, which needs the Markdown library (a development dependency, absent from the image).
 */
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
