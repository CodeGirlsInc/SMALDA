import robots from '../app/robots';
import sitemap from '../app/sitemap';
import { defaultStateConfig } from '../lib/state-config';
import { routing } from '../i18n/routing';

describe('ibinola Frontend Features (FE-99, FE-98, FE-97, FE-96)', () => {
  it('robots disallows localized verification and protected routes', () => {
    const rules = robots().rules;
    const rule = Array.isArray(rules) ? rules[0] : rules;
    const disallowed = Array.isArray(rule.disallow)
      ? rule.disallow
      : [rule.disallow];

    expect(disallowed).toContain('/verify/');
    for (const locale of routing.locales) {
      if (locale !== routing.defaultLocale) {
        expect(disallowed).toContain(`/${locale}/verify/`);
        expect(disallowed).toContain(`/${locale}/admin/`);
      }
    }
    expect(disallowed).toContain('/admin/');
    expect(disallowed).not.toContain('/');
    expect(disallowed).not.toContain('/dashboard/');
  });

  it('sitemap exports root marketing URL', () => {
    const entries = sitemap();
    expect(entries[0].url).toBe('https://smalda.org');
  });

  it('defaultStateConfig sets server state strategy', () => {
    expect(defaultStateConfig.serverStateStrategy).toBe('ReactServerComponents');
  });
});
