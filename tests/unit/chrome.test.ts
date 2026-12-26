import { expect, it } from 'vitest';
import { app } from '../../src/app.tsx';
import { Layout } from '../../src/views/layout.tsx';
import { APP_CSS } from '../../src/views/assets.ts';
import { THEME_CSS } from '../../src/views/theme.ts';
it('groups account controls together and puts payment attribution in the footer', async () => {
  const html = await Layout({ title: 'Portal', realm: 'customer', who: 'buyer@example.test' })!.toString();
  expect(html).toContain('class="account-controls"');
  const main = html.split('<main')[1]!.split('</main>')[0]!;
  expect(main).not.toContain('Powered by Stripe');
  const footer = html.split('<footer')[1]!;
  // One badge per theme. The stylesheet shows one at a time, so screen readers hear it once.
  expect(footer).toMatch(/<a class="stripe-badge" href="https:\/\/stripe\.com"[^>]*><img class="on-light" src="\/assets\/powered-by-stripe-blurple\.svg"[^>]*alt="Powered by Stripe"[^>]*><img class="on-dark" src="\/assets\/powered-by-stripe-white\.svg"[^>]*alt="Powered by Stripe"/);
  expect(footer.match(/href="https:\/\/repasscloud.com"/g)).toHaveLength(1);
});

it('serves the Stripe badge in both colours', async () => {
  for (const [name, colour] of [['blurple', '#635bff'], ['white', '#fff']]) {
    const res = await app.request(`/assets/powered-by-stripe-${name}.svg`);
    expect(res.headers.get('content-type')).toBe('image/svg+xml');
    const svg = await res.text();
    expect(svg).toContain(`fill="${colour}"`);
    expect(svg).not.toContain('<style'); // our security policy blocks inline styles
  }
});
it('shows the badge that matches the theme', () => {
  expect(APP_CSS).toContain('.on-light{display:block}.on-dark{display:none}');
  for (const root of [':root:not([data-theme=light])', ':root[data-theme=dark]']) { // system setting and explicit choice
    expect(THEME_CSS).toContain(`${root} .on-light{display:none}${root} .on-dark{display:block}`);
  }
});
