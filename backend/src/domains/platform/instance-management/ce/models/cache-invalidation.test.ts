import { RuleViolationError } from "@app/domains/lib/errors";

import { CacheInvalidation, CacheType } from "./cache-invalidation";

describe("CacheInvalidation.create", () => {
  test.each([[CacheType.ALL], [CacheType.SECRETS]])("should clear the secrets cache for type %s", (type) => {
    // Action
    const invalidation = CacheInvalidation.create(type);

    // Assert
    expect(invalidation.clearsSecrets()).toBe(true);
    expect(invalidation.jobId).toBe(`invalidate-cache-${type}`);
  });

  test("should refuse a type it does not know", () => {
    // Action
    const create = () => CacheInvalidation.create("projects");

    // Assert
    expect(create).toThrow(new RuleViolationError({ message: "Unknown cache type 'projects'" }));
  });
});
