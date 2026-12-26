// The one place colours are defined. Values follow Swoovr Standard (docs/design/tokens.css) so the
// products look related; the branding stays RePass Cloud. Colour is reserved for meaning
// (success, warning, danger) and is always paired with text or an icon.

export const LIGHT = {
  bg: '#fafafa', card: '#ffffff', soft: '#f4f4f4', fg: '#0a0a0a', muted: '#636363', line: '#e5e5e5',
  control: '#808080', primary: '#0a0a0a', 'primary-hover': '#333333', 'on-primary': '#fafafa',
  ok: '#1e7a46', warn: '#8a5300', danger: '#c0262d', 'on-danger': '#ffffff',
} as const;

export type Palette = { readonly [K in keyof typeof LIGHT]: string };

export const DARK: Palette = {
  bg: '#0a0a0a', card: '#161616', soft: '#1f1f1f', fg: '#f5f5f5', muted: '#a3a3a3', line: '#2a2a2a',
  control: '#7a7a7a', primary: '#ffffff', 'primary-hover': '#d4d4d4', 'on-primary': '#0a0a0a',
  ok: '#5fd08f', warn: '#f5b84a', danger: '#ff7a7f', 'on-danger': '#0a0a0a',
};

const declare = (scheme: 'light' | 'dark', p: Palette) => `color-scheme:${scheme};${Object.entries(p).map(([k, v]) => `--${k}:${v}`).join(';')}`;

/** Artwork that comes in one colour per theme: show the dark one instead of the light one. */
const badge = (root: string) => `${root} .on-light{display:none}${root} .on-dark{display:block}`;

/** Light by default, dark when the system asks for it, and an explicit choice beats both. */
export const THEME_CSS = `:root{${declare('light', LIGHT)}}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]){${declare('dark', DARK)}}${badge(':root:not([data-theme=light])')}}
:root[data-theme=dark]{${declare('dark', DARK)}}${badge(':root[data-theme=dark]')}`;

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG 2 contrast ratio between two #rrggbb colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}
