import robots from "@/app/robots";
import { routing } from "@/i18n/routing";

describe("robots", () => {
  it("disallows verification and protected routes in every locale", () => {
    const rules = robots().rules;
    const rule = Array.isArray(rules) ? rules[0] : rules;
    const disallowed = [rule.disallow].flat();

    expect(rule.allow).toBe("/");
    for (const locale of routing.locales) {
      const prefix = locale === routing.defaultLocale ? "" : `/${locale}`;
      expect(disallowed).toContain(`${prefix}/verify/`);
      expect(disallowed).toContain(`${prefix}/admin/`);
    }
    expect(disallowed).not.toContain("/");
    expect(disallowed).not.toContain("/dashboard/");
  });
});
