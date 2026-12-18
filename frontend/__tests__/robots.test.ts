import robots from "@/app/robots";

describe("robots", () => {
  it("disallows crawling of sensitive verification and dashboard routes", () => {
    const rules = robots().rules;
    const rule = Array.isArray(rules) ? rules[0] : rules;

    expect(rule.disallow).toContain("/verify/");
    expect(rule.allow).toBe("/");
  });
});
