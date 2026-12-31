import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { Resource } from "./resource";

const createResource = (externalId = "1") =>
  Resource.create({ externalId, name: "group/one", dataSourceId: "ds-1" }, new Date("2026-01-01T00:00:00Z"));

describe("Resource.notInDataSource", () => {
  test("should name both IDs when the data source doesn't have the resource", () => {
    // Action
    const error = Resource.notInDataSource({ resourceId: "resource-1", dataSourceId: "ds-1" });

    // Assert
    expect(error).toBeInstanceOf(EntityNotFoundError);
    expect(error.message).toBe(
      'Could not find Secret Scanning Resource with ID "resource-1" for Data Source with ID "ds-1"'
    );
  });
});

describe("Resource.selectNew", () => {
  test("should compare provider IDs, so a renamed resource isn't new", () => {
    expect(
      Resource.selectNew(
        [createResource("1")],
        [
          { externalId: "1", name: "group/renamed" },
          { externalId: "2", name: "group/two" }
        ]
      )
    ).toEqual([{ externalId: "2", name: "group/two" }]);
  });
});

describe("Resource.assertAnyToScan", () => {
  test("should refuse an empty scan, naming the resource when only one was asked for", () => {
    expect(() => Resource.assertAnyToScan([])).toThrow(
      new RuleViolationError({ message: "This data source has no resources to scan. Add one, then try again." })
    );
    expect(() => Resource.assertAnyToScan([], { externalId: "1" })).toThrow(
      new RuleViolationError({ message: "This resource is no longer in the data source." })
    );
    expect(() => Resource.assertAnyToScan([createResource()])).not.toThrow();
  });
});

describe("Resource.rename", () => {
  test("should change only the name", () => {
    // Setup
    const resource = createResource();

    // Assert
    expect(resource.rename("group/renamed").toJSON()).toEqual({ ...resource.toJSON(), name: "group/renamed" });
  });
});

describe("Resource.isGitHubRepository", () => {
  test("should compare the repository's ID with the stored one", () => {
    expect(createResource("12").isGitHubRepository(12)).toBe(true);
    expect(createResource("12").isGitHubRepository(13)).toBe(false);
  });
});

describe("Resource.findingsUrl", () => {
  test("should be undefined when the site URL or the org isn't known", () => {
    // Setup
    const resource = createResource();

    // Assert
    expect(resource.findingsUrl({ siteUrl: "https://app.test", orgId: "org-1" })).toBe(
      `https://app.test/organizations/org-1/secret-scanning/findings?resourceId=${resource.id}`
    );
    expect(resource.findingsUrl({ siteUrl: undefined, orgId: "org-1" })).toBeUndefined();
    expect(resource.findingsUrl({ siteUrl: "https://app.test", orgId: undefined })).toBeUndefined();
  });
});
