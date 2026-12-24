import { describe, expect, it } from 'vitest';
import { APP_CSS } from '../../src/views/assets.ts';
import { contrast, DARK, LIGHT, THEME_CSS, type Palette } from '../../src/views/theme.ts';

describe.each<[string, Palette]>([['light', LIGHT], ['dark', DARK]])('%s theme', (_name, p) => {
  it.each(['bg', 'card', 'soft'] as const)('keeps text readable on %s', (surface) => {
    for (const text of ['fg', 'muted', 'ok', 'warn', 'danger'] as const) {
      expect(contrast(p[text], p[surface]), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('keeps button labels readable, including on hover', () => {
    expect(contrast(p['on-primary'], p.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(p['on-primary'], p['primary-hover'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(p['on-danger'], p.danger)).toBeGreaterThanOrEqual(4.5);
  });
  it('keeps input and button outlines visible', () => {
    for (const surface of ['bg', 'card', 'soft'] as const) expect(contrast(p.control, p[surface]), surface).toBeGreaterThanOrEqual(3);
  });
});

it('uses the colours agreed for the monochrome theme', () => {
  expect(DARK).toMatchObject({ bg: '#0a0a0a', card: '#161616', fg: '#f5f5f5', muted: '#a3a3a3', primary: '#ffffff' });
  expect(LIGHT).toMatchObject({ bg: '#fafafa', card: '#ffffff', primary: '#0a0a0a' });
});

it('gives system dark and explicit dark the same declarations', () => {
  const system = /:root:not\(\[data-theme=light\]\)\{([^}]+)\}/.exec(THEME_CSS)?.[1];
  const explicit = /:root\[data-theme=dark\]\{([^}]+)\}/.exec(THEME_CSS)?.[1];
  expect(system).toBeTruthy();
  expect(system).toBe(explicit);
});

it('only uses colour variables that the theme defines', () => {
  const used = new Set([...APP_CSS.matchAll(/var\(--([a-z-]+)\)/g)].map((m) => m[1]!));
  expect([...used].filter((v) => !(v in LIGHT))).toEqual([]);
});
