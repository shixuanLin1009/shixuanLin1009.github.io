/** Share-preview images (og:image), drawn at build time by `src/pages/og/[...slug].png.ts`. */

/** The image for a page. Tag pages share the blog's image, and 404 uses the home page's. */
export function ogPath(pathname: string): string {
  const path = pathname.replace(/^\/|\/$|\.html$/g, '').replace(/\/$/, '');
  if (/(^|\/)blog\/tags\//.test(path)) return `/og/${path.startsWith('zh/') ? 'zh/blog' : 'blog'}.png`;
  if (path === '' || path === '404') return '/og/index.png';
  return path === 'zh' ? '/og/zh/index.png' : `/og/${path}.png`;
}
