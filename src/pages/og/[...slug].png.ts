import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import type { APIRoute, GetStaticPaths } from 'astro';
import { getCollection } from 'astro:content';
import satori, { type Font } from 'satori';
import sharp from 'sharp';
import { getProfile, getServices, getSettings, getShowcase } from '../../lib/content';
import { t, type Locale } from '../../lib/i18n';
import { paletteAccent } from '../../schemas';

type Card = { title: string; text?: string; kicker?: string; image?: string; round?: boolean; locale: Locale };

const WIDTH = 1200;
const HEIGHT = 630;

export const getStaticPaths = (async () => {
  const cards: Record<string, Card> = {};
  for (const locale of ['en', 'zh-TW'] as const) {
    const at = (path: string) => (locale === 'en' ? path : `zh/${path}`);
    const [profile, services, showcase] = await Promise.all([getProfile(locale), getServices(locale), getShowcase(locale)]);
    cards[at('index')] = { locale, title: profile.name, kicker: profile.headline, text: profile.tagline, image: profile.avatar, round: true };
    cards[at('services')] = { locale, title: services.title, text: services.intro };
    cards[at('resume')] = { locale, title: t(locale, 'resume.title'), text: profile.resumeHeadline ?? profile.headline, image: profile.avatar, round: true };
    cards[at('publications')] = { locale, title: t(locale, 'pub.title'), text: t(locale, 'pub.intro') };
    cards[at('blog')] = { locale, title: t(locale, 'blog.title') };
    for (const item of showcase) {
      cards[at(`work/${item.id}`)] = { locale, title: item.title, kicker: item.org, text: item.summary, image: item.cover };
    }
  }
  for (const post of await getCollection('blog')) {
    cards[`blog/${post.id}`] = { locale: post.data.lang, title: post.data.title, text: post.data.description };
  }
  return Object.entries(cards).map(([slug, card]) => ({ params: { slug }, props: card }));
}) satisfies GetStaticPaths;

const font = (pkg: string, file: string) => readFileSync(resolve(`node_modules/@fontsource/${pkg}/files/${file}-normal.woff`));
// Build-time only: visitors never download the Chinese font. One shared array, so satori parses it once.
let fonts: Font[] | undefined;
const getFonts = () =>
  (fonts ??= ([500, 700] as const).flatMap((weight) => [
    { name: 'Latin', weight, data: font('schibsted-grotesk', `schibsted-grotesk-latin-${weight}`) },
    { name: 'TC', weight, data: font('noto-sans-tc', `noto-sans-tc-chinese-traditional-${weight}`) },
  ]));

// The main Chinese file lacks full-width punctuation and rare characters; those are in numbered subsets.
const subsets: [string, [number, number][]][] = Object.entries(
  JSON.parse(readFileSync(resolve('node_modules/@fontsource/noto-sans-tc/unicode.json'), 'utf8')) as Record<string, string>,
).map(([key, ranges]) => [
  key.replace(/[[\]]/g, ''),
  ranges.split(',').map((range) => {
    const [from, to] = range.trim().slice(2).split('-').map((hex) => parseInt(hex, 16));
    return [from, to ?? from];
  }),
]);
async function missingGlyphs(_lang: string, segment: string): Promise<Font[]> {
  const names = new Set<string>();
  for (const char of segment) {
    const code = char.codePointAt(0)!;
    const name = subsets.find(([, ranges]) => ranges.some(([from, to]) => code >= from && code <= to))?.[0];
    if (name) names.add(name);
    else console.warn(`[og] no font has "${char}"`);
  }
  return [...names].flatMap((name) =>
    ([500, 700] as const).map((weight) => ({ name: `TC ${name}`, weight, data: font('noto-sans-tc', `noto-sans-tc-${name}-${weight}`) })),
  );
}

async function dataUri(path: string | undefined) {
  if (!path?.startsWith('/')) return;
  const file = resolve(`public${path}`);
  if (!existsSync(file)) return;
  const png = await sharp(file).resize({ width: 1000, height: 1000, fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
  return { src: `data:image/png;base64,${png.data.toString('base64')}`, ratio: png.info.width / png.info.height };
}

const h = (style: Record<string, unknown>, children?: unknown) => ({ type: 'div', props: { style: { display: 'flex', ...style }, children } });
/** Clamped text needs `display: block`. */
const text = (value: string, lines: number, style: Record<string, unknown>) =>
  h({ display: 'block', lineClamp: lines, wordBreak: 'break-word', ...style }, value);

export const GET: APIRoute<Card> = async ({ props, site }) => {
  const [profile, settings, image] = await Promise.all([getProfile(props.locale), getSettings(props.locale), dataUri(props.image)]);
  const accent = paletteAccent[settings.palette];
  const box = props.round ? { w: 300, h: 300 } : { w: 470, h: 400 };
  // Fit the picture inside its box without cropping: most covers are diagrams.
  const w = image ? Math.min(box.w, box.h * image.ratio) : 0;
  const long = image && !props.round ? [28, 14] : [48, 22];
  const size = props.title.length > long[props.locale === 'en' ? 0 : 1] ? 46 : 64;

  const card = h(
    { width: WIDTH, height: HEIGHT, flexDirection: 'column', justifyContent: 'space-between', background: '#fafbfd', color: '#0f172a', boxSizing: 'border-box', padding: '56px 72px 44px', fontFamily: 'Latin, TC', borderBottom: `14px solid ${accent}` },
    [
      h({ flex: 1, alignItems: 'center', justifyContent: 'space-between' }, [
        h({ flexDirection: 'column', width: image ? 1056 - box.w - 56 : 940 }, [
          props.kicker && text(props.kicker, 1, { fontSize: 27, fontWeight: 500, color: accent, marginBottom: 16 }),
          text(props.title, 4, { fontSize: size, fontWeight: 700, lineHeight: 1.2, letterSpacing: props.locale === 'en' ? -1 : 0 }),
          props.text && text(props.text, 3, { fontSize: 27, fontWeight: 500, lineHeight: 1.5, color: '#5b6478', marginTop: 22 }),
        ].filter(Boolean)),
        image && {
          type: 'img',
          props: { src: image.src, width: w, height: w / image.ratio, style: { borderRadius: props.round ? 999 : 14, border: '1px solid #e3e7ef' } },
        },
      ].filter(Boolean)),
      h({ alignItems: 'center', fontSize: 25, fontWeight: 500, color: '#5b6478' }, [h({ color: '#0f172a', fontWeight: 700, marginRight: 18 }, profile.name), h({}, site?.host ?? '')]),
    ],
  );
  const svg = await satori(card as Parameters<typeof satori>[0], { width: WIDTH, height: HEIGHT, fonts: getFonts(), loadAdditionalAsset: missingGlyphs });
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: WIDTH } }).render().asPng();
  return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } });
};
