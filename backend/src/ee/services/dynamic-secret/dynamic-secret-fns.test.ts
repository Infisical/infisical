import { z } from "zod";

import { validateDynamicSecretTtl } from "./dynamic-secret-fns";

const ttlSchema = z.string().superRefine(validateDynamicSecretTtl);

const issuesFor = (ttl: string) => {
  const result = ttlSchema.safeParse(ttl);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

describe("validateDynamicSecretTtl", () => {
  test.each(["1m", "30m", "8h", "7d", "52w", "10y"])("accepts %s", (ttl) => {
    expect(issuesFor(ttl)).toEqual([]);
  });

  test.each(["1mo", "abc", "1 fortnight", "10 minutes later"])("refuses %s, which is not a duration", (ttl) => {
    expect(issuesFor(ttl)).toEqual(["TTL must be a valid duration, such as 30m, 8h or 7d"]);
  });

  test("refuses an empty string", () => {
    expect(issuesFor("")).toEqual(["TTL must be a valid duration, such as 30m, 8h or 7d"]);
  });

  test("refuses a TTL under a minute", () => {
    expect(issuesFor("30s")).toEqual(["TTL must be greater than 1min"]);
  });

  test("refuses a TTL over 10 years", () => {
    expect(issuesFor("11y")).toEqual(["TTL must be less than 10 years"]);
  });
});
