import { beforeEach, describe, expect, test, vi } from "vitest";

import { GitLabDataSourceScope } from "./gitlab-secret-scanning-enums";
import { GitLabSecretScanningFactory } from "./gitlab-secret-scanning-factory";

const show = vi.fn();
const all = vi.fn();

vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  GitLabClient: class {
    // eslint-disable-next-line class-methods-use-this
    createSdkClient() {
      return { Projects: { show, all } };
    }
  }
}));

const GROUP_ID = 7;

const getResourceName = (config: Record<string, unknown>, applyListFilters = true) =>
  GitLabSecretScanningFactory({} as never).getResourceName({ connection: {}, config } as never, "42", applyListFilters);

const groupConfig = { scope: GitLabDataSourceScope.Group, groupId: GROUP_ID };

const project = (overrides: Record<string, unknown> = {}) => ({
  id: 42,
  pathWithNamespace: "group/one",
  archived: false,
  namespace: { id: GROUP_ID },
  sharedWithGroups: [],
  ...overrides
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GitLab getResourceName for a group data source", () => {
  test("returns the current name of a project in the group", async () => {
    show.mockResolvedValue(project({ pathWithNamespace: "group/renamed" }));

    await expect(getResourceName(groupConfig)).resolves.toBe("group/renamed");
  });

  test("returns a project shared with the group, which the group's project list includes", async () => {
    show.mockResolvedValue(project({ namespace: { id: 99 }, sharedWithGroups: [{ groupId: GROUP_ID }] }));

    await expect(getResourceName(groupConfig)).resolves.toBe("group/one");
  });

  test.each([
    ["an archived project", project({ archived: true })],
    ["a project that moved out of the group or is in a subgroup", project({ namespace: { id: 99 } })]
  ])("leaves out %s, as the group's project list does", async (_name, found) => {
    show.mockResolvedValue(found);

    await expect(getResourceName(groupConfig)).resolves.toBeUndefined();
  });

  test("returns a subgroup project when the list's filters are off, for the scan of a resource a push added", async () => {
    show.mockResolvedValue(project({ namespace: { id: 99 }, pathWithNamespace: "group/subgroup/one" }));

    await expect(getResourceName(groupConfig, false)).resolves.toBe("group/subgroup/one");
  });
});

describe("GitLab getResourceName for an account data source", () => {
  const accountConfig = { scope: GitLabDataSourceScope.Account };

  test("asks the project list for this one project with the list's own filters", async () => {
    all.mockResolvedValue([project()]);

    await expect(getResourceName(accountConfig)).resolves.toBe("group/one");

    expect(all).toHaveBeenCalledWith({ membership: true, archived: false, idAfter: 41, idBefore: 43 });
    expect(show).not.toHaveBeenCalled();
  });

  test("leaves out a project the list does not return (archived, or the user is no longer a member)", async () => {
    all.mockResolvedValue([]);

    await expect(getResourceName(accountConfig)).resolves.toBeUndefined();
  });

  test("ignores other projects if a GitLab version does not narrow the list by ID", async () => {
    all.mockResolvedValue([project({ id: 1, pathWithNamespace: "group/other" })]);

    await expect(getResourceName(accountConfig)).resolves.toBeUndefined();
  });
});

describe("GitLab getResourceName for a single-project data source", () => {
  test("keeps the configured project when it is archived, which its list also returns", async () => {
    show.mockResolvedValue(project({ archived: true }));

    await expect(getResourceName({ scope: GitLabDataSourceScope.Project, projectId: 42 })).resolves.toBe("group/one");
  });

  test("leaves out a resource of an earlier projectId, without a call to GitLab", async () => {
    show.mockResolvedValue(project());

    await expect(getResourceName({ scope: GitLabDataSourceScope.Project, projectId: 43 })).resolves.toBeUndefined();
    expect(show).not.toHaveBeenCalled();
  });

  test("does not apply that rule when the list's filters are off", async () => {
    show.mockResolvedValue(project());

    await expect(getResourceName({ scope: GitLabDataSourceScope.Project, projectId: 43 }, false)).resolves.toBe(
      "group/one"
    );
  });
});
