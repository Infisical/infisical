import { GitbeakerRequestError } from "@gitbeaker/rest";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { GitLabDataSourceScope } from "../../models/providers/gitlab/gitlab-secret-scanning-enums";
import { FakeScannerClient } from "../../testing/fake-scanner-client";
import { GitLabScanProviderClient } from "./client";

const projects = { show: vi.fn(), all: vi.fn() };
const groups = { show: vi.fn(), allProjects: vi.fn() };
const projectHooks = { add: vi.fn(), edit: vi.fn(), remove: vi.fn() };
const groupHooks = { add: vi.fn(), edit: vi.fn(), remove: vi.fn() };
const commits = { show: vi.fn(), showDiff: vi.fn() };
const users = { showCurrentUser: vi.fn() };
const warn = vi.hoisted(() => vi.fn());

vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getGitLabInstanceUrl: async () => "https://gitlab.example.com",
  GitLabClient: class {
    // eslint-disable-next-line class-methods-use-this
    createSdkClient() {
      return {
        Projects: projects,
        Groups: groups,
        ProjectHooks: projectHooks,
        GroupHooks: groupHooks,
        Commits: commits,
        Users: users
      };
    }
  }
}));

vi.mock("@app/lib/logger", () => ({ logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const GROUP_ID = 7;
const HOOK_URL = "https://app.example.com/secret-scanning/webhooks/gitlab";

let scanner: FakeScannerClient;
let client: GitLabScanProviderClient;
const dataSourceWith = (config: Record<string, unknown>) =>
  ({ id: "ds-1", name: "my-source", connection: { credentials: { accessToken: "pat" } }, config }) as never;

const groupConfig = { scope: GitLabDataSourceScope.Group, groupId: GROUP_ID };
const projectConfig = { scope: GitLabDataSourceScope.Project, projectId: 42 };
const accountConfig = { scope: GitLabDataSourceScope.Account };

const getResourceName = (config: Record<string, unknown>, applyListFilters = true) =>
  client.findResourceName({ dataSource: dataSourceWith(config), externalId: "42", applyListFilters });

const project = (overrides: Record<string, unknown> = {}) => ({
  id: 42,
  pathWithNamespace: "group/one",
  archived: false,
  namespace: { id: GROUP_ID },
  sharedWithGroups: [],
  ...overrides
});

const gitbeakerError = (description: string, status = 403) =>
  new GitbeakerRequestError("Forbidden", { cause: { description, response: { status } } } as never);

const addsHooksFor = (refused: string[] = []) => {
  projectHooks.add.mockImplementation(async (name: string) => {
    if (refused.includes(name)) throw gitbeakerError("insufficient role");
    return { id: Number(name.slice(-1)) * 10, projectId: Number(name.slice(-1)) };
  });
};

const hook = (n: number) => ({ projectId: n, projectName: `group/p${n}`, hookId: n * 10 });

beforeEach(() => {
  vi.resetAllMocks();
  scanner = new FakeScannerClient();
  client = new GitLabScanProviderClient({} as never, {} as never, scanner, "https://app.example.com");
});

describe("GitLabScanProviderClient.findResourceName for a group data source", () => {
  test("should return the current name of a project in the group", async () => {
    projects.show.mockResolvedValue(project({ pathWithNamespace: "group/renamed" }));

    await expect(getResourceName(groupConfig)).resolves.toBe("group/renamed");
  });

  test("should return a project shared with the group, which the group's project list includes", async () => {
    projects.show.mockResolvedValue(project({ namespace: { id: 99 }, sharedWithGroups: [{ groupId: GROUP_ID }] }));

    await expect(getResourceName(groupConfig)).resolves.toBe("group/one");
  });

  test.each([
    ["an archived project", project({ archived: true })],
    ["a project that moved out of the group or is in a subgroup", project({ namespace: { id: 99 } })]
  ])("should leave out %s, as the group's project list does", async (_name, found) => {
    projects.show.mockResolvedValue(found);

    await expect(getResourceName(groupConfig)).resolves.toBeUndefined();
  });

  test("should return a subgroup project when the list's filters are off", async () => {
    projects.show.mockResolvedValue(project({ namespace: { id: 99 }, pathWithNamespace: "group/subgroup/one" }));

    await expect(getResourceName(groupConfig, false)).resolves.toBe("group/subgroup/one");
  });

  test("should return undefined when GitLab answers 404", async () => {
    projects.show.mockRejectedValue(gitbeakerError("not found", 404));

    await expect(getResourceName(groupConfig)).resolves.toBeUndefined();
  });
});

describe("GitLabScanProviderClient.findResourceName for an account data source", () => {
  test("should ask the project list for this one project with the list's own filters", async () => {
    projects.all.mockResolvedValue([project()]);

    await expect(getResourceName(accountConfig)).resolves.toBe("group/one");

    expect(projects.all).toHaveBeenCalledWith({ membership: true, archived: false, idAfter: 41, idBefore: 43 });
    expect(projects.show).not.toHaveBeenCalled();
  });

  test("should leave out a project the list does not return", async () => {
    projects.all.mockResolvedValue([]);

    await expect(getResourceName(accountConfig)).resolves.toBeUndefined();
  });

  test("should ignore other projects if GitLab does not narrow the list by ID", async () => {
    projects.all.mockResolvedValue([project({ id: 1, pathWithNamespace: "group/other" })]);

    await expect(getResourceName(accountConfig)).resolves.toBeUndefined();
  });
});

describe("GitLabScanProviderClient.findResourceName for a single-project data source", () => {
  test("should keep the configured project when it is archived, which its list also returns", async () => {
    projects.show.mockResolvedValue(project({ archived: true }));

    await expect(getResourceName(projectConfig)).resolves.toBe("group/one");
  });

  test("should leave out a resource of an earlier projectId, without a call to GitLab", async () => {
    projects.show.mockResolvedValue(project());

    await expect(getResourceName({ ...projectConfig, projectId: 43 })).resolves.toBeUndefined();
    expect(projects.show).not.toHaveBeenCalled();
  });

  test("should not apply that rule when the list's filters are off", async () => {
    projects.show.mockResolvedValue(project());

    await expect(getResourceName({ ...projectConfig, projectId: 43 }, false)).resolves.toBe("group/one");
  });
});

describe("GitLabScanProviderClient.listResources", () => {
  test("should list the user's projects 100 per page for an account", async () => {
    projects.all.mockResolvedValue([project()]);

    await expect(client.listResources(dataSourceWith(accountConfig))).resolves.toEqual([
      { externalId: "42", name: "group/one" }
    ]);
    expect(projects.all).toHaveBeenCalledWith({ membership: true, archived: false, perPage: 100 });
  });

  test("should list the group's projects 100 per page for a group", async () => {
    groups.allProjects.mockResolvedValue([project()]);

    await client.listResources(dataSourceWith(groupConfig));

    expect(groups.allProjects).toHaveBeenCalledWith(GROUP_ID, { archived: false, perPage: 100 });
  });

  test("should refuse a configured project GitLab does not return", async () => {
    projects.show.mockResolvedValue(undefined);

    await expect(client.listResources(dataSourceWith(projectConfig))).rejects.toThrow(
      new RuleViolationError({ message: "Could not find project with ID 42." })
    );
  });
});

describe("GitLabScanProviderClient.registerWebhook and bindWebhook", () => {
  test("should add an unbound group hook and then point it at the data source", async () => {
    groups.show.mockResolvedValue({ id: GROUP_ID });
    groupHooks.add.mockResolvedValue({ id: 5 });

    const credentials = await client.registerWebhook(dataSourceWith(groupConfig));
    await client.bindWebhook({ dataSource: dataSourceWith(groupConfig), credentials: credentials! });

    expect(groupHooks.add).toHaveBeenCalledWith(GROUP_ID, HOOK_URL, {
      token: credentials!.token,
      pushEvents: true,
      enableSslVerification: true,
      name: "Infisical Secret Scanning - my-source"
    });
    expect(groupHooks.edit).toHaveBeenCalledWith(GROUP_ID, 5, HOOK_URL, {
      name: "Infisical Secret Scanning - ds-1",
      custom_headers: [{ key: "x-data-source-id", value: "ds-1" }]
    });
  });

  test("should register nothing for an account", async () => {
    await expect(client.registerWebhook(dataSourceWith(accountConfig))).resolves.toBeUndefined();
    expect(projectHooks.add).not.toHaveBeenCalled();
    expect(groupHooks.add).not.toHaveBeenCalled();
  });

  test("should report GitLab's reason when the hook is refused", async () => {
    projects.show.mockResolvedValue(project());
    projectHooks.add.mockRejectedValue(gitbeakerError("insufficient role"));

    await expect(client.registerWebhook(dataSourceWith(projectConfig))).rejects.toThrow(
      new RuleViolationError({ message: "Forbidden: insufficient role" })
    );
  });

  test("should leave the hook for the caller to remove when binding fails", async () => {
    projectHooks.edit.mockRejectedValue(new Error("edit failed"));

    await expect(
      client.bindWebhook({ dataSource: dataSourceWith(projectConfig), credentials: { token: "t", hookId: 5 } })
    ).rejects.toThrow("edit failed");
    expect(projectHooks.remove).not.toHaveBeenCalled();
  });
});

describe("GitLabScanProviderClient.createWebhook", () => {
  test("should remove the hook it added when binding fails", async () => {
    projects.show.mockResolvedValue(project());
    projectHooks.add.mockResolvedValue({ id: 5 });
    projectHooks.edit.mockRejectedValue(new Error("edit failed"));

    await expect(
      client.createWebhook({ dataSource: dataSourceWith(projectConfig), resourceNames: [] })
    ).rejects.toThrow("edit failed");
    expect(projectHooks.remove).toHaveBeenCalledWith(42, 5);
  });

  test("should throw the binding failure when the removal is also refused", async () => {
    groups.show.mockResolvedValue({ id: GROUP_ID });
    groupHooks.add.mockResolvedValue({ id: 5 });
    groupHooks.edit.mockRejectedValue(new Error("edit failed"));
    groupHooks.remove.mockRejectedValue(new Error("remove failed"));

    await expect(client.createWebhook({ dataSource: dataSourceWith(groupConfig), resourceNames: [] })).rejects.toThrow(
      "edit failed"
    );
    expect(groupHooks.remove).toHaveBeenCalledWith(GROUP_ID, 5);
  });

  test("should hook every project of an account", async () => {
    addsHooksFor();

    const credentials = await client.createWebhook({
      dataSource: dataSourceWith(accountConfig),
      resourceNames: ["group/p1", "group/p2"]
    });

    expect(credentials).toEqual({ token: expect.any(String) as string, projectHooks: [hook(1), hook(2)] });
    expect(projectHooks.add).toHaveBeenCalledWith("group/p1", HOOK_URL, {
      token: credentials!.token,
      pushEvents: true,
      enableSslVerification: true,
      name: "Infisical Secret Scanning - ds-1",
      custom_headers: [{ key: "x-data-source-id", value: "ds-1" }]
    });
  });

  test("should do nothing for an account with no resources", async () => {
    await expect(
      client.createWebhook({ dataSource: dataSourceWith(accountConfig), resourceNames: [] })
    ).resolves.toBeUndefined();
  });

  test("should remove the hooks it added when one project refuses", async () => {
    addsHooksFor(["group/p2"]);

    await expect(
      client.createWebhook({ dataSource: dataSourceWith(accountConfig), resourceNames: ["group/p1", "group/p2"] })
    ).rejects.toThrow(
      'Could not add a webhook to 1 GitLab project(s): "group/p2" (insufficient role). Scanning new commits needs the connection to have at least the Maintainer role on every included project. Grant that role, remove these projects, or turn off Scan New Commits.'
    );
    expect(projectHooks.remove.mock.calls).toEqual([[1, 10]]);
  });
});

describe("GitLabScanProviderClient.updateWebhook", () => {
  const update = (resourceNames: string[]) =>
    client.updateWebhook({
      dataSource: dataSourceWith(accountConfig),
      resourceNames,
      credentials: { token: "t", projectHooks: [hook(1), hook(2)] }
    });

  test("should add missing hooks at once and remove stale ones only on finalize", async () => {
    addsHooksFor();

    const change = await update(["group/p2", "group/p3"]);

    expect(change!.credentials).toEqual({ token: "t", projectHooks: [hook(2), hook(3)] });
    expect(projectHooks.remove).not.toHaveBeenCalled();
    await change!.finalize();
    expect(projectHooks.remove.mock.calls).toEqual([[1, 10]]);
  });

  test("should remove only the added hooks on revert", async () => {
    addsHooksFor();

    const change = await update(["group/p2", "group/p3"]);
    await change!.revert();

    expect(projectHooks.remove.mock.calls).toEqual([[3, 30]]);
  });

  test("should remove the hooks it added when one project refuses", async () => {
    addsHooksFor(["group/p4"]);

    await expect(update(["group/p1", "group/p2", "group/p3", "group/p4"])).rejects.toThrow(RuleViolationError);
    expect(projectHooks.remove.mock.calls).toEqual([[3, 30]]);
  });

  test("should change nothing when the hooks already match", async () => {
    await expect(update(["group/p1", "group/p2"])).resolves.toBeUndefined();
  });

  test("should change nothing for a group data source", async () => {
    await expect(
      client.updateWebhook({
        dataSource: dataSourceWith(groupConfig),
        resourceNames: ["group/p1"],
        credentials: { token: "t", hookId: 1 }
      })
    ).resolves.toBeUndefined();
  });
});

describe("GitLabScanProviderClient.removeWebhook", () => {
  test("should remove every project hook and only log a refusal", async () => {
    projectHooks.remove.mockRejectedValueOnce(new Error("refused"));

    await client.removeWebhook({
      dataSource: dataSourceWith(accountConfig),
      credentials: { token: "t", projectHooks: [hook(1), hook(2)] }
    });

    expect(projectHooks.remove).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      expect.any(Error),
      "secretScanningV2: GitLab - Failed to remove project webhook [projectId=1] [hookId=10]"
    );
  });

  test("should remove a group hook and swallow a refusal", async () => {
    groupHooks.remove.mockRejectedValue(new Error("refused"));

    await expect(
      client.removeWebhook({ dataSource: dataSourceWith(groupConfig), credentials: { token: "t", hookId: 5 } })
    ).resolves.toBeUndefined();
    expect(groupHooks.remove).toHaveBeenCalledWith(GROUP_ID, 5);
  });
});

describe("GitLabScanProviderClient.cloneResource", () => {
  test("should clone with the user's token and the instance's host", async () => {
    users.showCurrentUser.mockResolvedValue({ username: "bot" });
    projects.show.mockResolvedValue({ statistics: { repositorySize: 2048 } });

    const path = await client.cloneResource({
      dataSource: dataSourceWith(accountConfig),
      resourceName: "group/one",
      folder: "/tmp/x"
    });

    expect(path).toBe("/tmp/x/repo.git");
    expect(projects.show).toHaveBeenCalledWith("group/one", { statistics: true });
    expect(scanner.clones).toEqual([
      { cloneUrl: "https://bot:pat@gitlab.example.com/group/one.git", repoPath: "/tmp/x/repo.git" }
    ]);
  });

  test("should not clone a project GitLab reports over the size limit", async () => {
    users.showCurrentUser.mockResolvedValue({ username: "bot" });
    projects.show.mockResolvedValue({ statistics: { repositorySize: 5 * 1024 * 1024 } });
    scanner.maxRepositorySizeMb = 1;

    await expect(
      client.cloneResource({ dataSource: dataSourceWith(accountConfig), resourceName: "group/one", folder: "/tmp/x" })
    ).rejects.toThrow("exceeds the 1 MB scanning limit");
    expect(scanner.clones).toEqual([]);
  });

  test("should refuse an invalid project name", async () => {
    users.showCurrentUser.mockResolvedValue({ username: "bot" });

    await expect(
      client.cloneResource({ dataSource: dataSourceWith(accountConfig), resourceName: "a b", folder: "/tmp/x" })
    ).rejects.toThrow("Invalid GitLab project name");
    expect(scanner.clones).toEqual([]);
  });
});

const match = { RuleID: "rule", StartLine: 2, EndLine: 2, StartColumn: 3, Secret: "s", Tags: [] } as never;

describe("GitLabScanProviderClient.scanChanges", () => {
  const commit = {
    id: "abc1234",
    message: "add key",
    timestamp: "2026-01-01T00:00:00Z",
    author: { name: "Ann", email: "ann@example.com" }
  };
  const scan = (config: Record<string, unknown> = {}) =>
    client.scanChanges({
      dataSource: dataSourceWith({ ...groupConfig, ...config }),
      resourceName: "group/one",
      payload: { project: { id: 42 }, commits: [commit] } as never,
      config: { path: "/tmp/scan.toml", content: "" }
    });

  test("should place matches on the file's own lines and skip deleted files", async () => {
    commits.showDiff.mockResolvedValue([
      { deletedFile: true, diff: "", newPath: "gone" },
      { deletedFile: false, diff: "@@ -1,0 +9,1 @@\n+key", newPath: "a.env" }
    ]);
    scanner.findMatches = () => [match];

    const { findings } = await scan();

    expect(scanner.contentScans).toEqual([{ contents: ["\nkey"], configPath: "/tmp/scan.toml" }]);
    expect(findings).toEqual([
      expect.objectContaining({
        fingerprint: "abc1234:a.env:rule:9:3",
        secretValue: "s",
        details: expect.objectContaining({
          author: "Ann",
          link: "https://gitlab.com/group/one/blob/abc1234/a.env#L9"
        }) as unknown
      })
    ]);
  });

  test("should skip a merge commit when merge commits are not scanned", async () => {
    commits.show.mockResolvedValue({ parentIds: ["a", "b"] });

    await expect(scan({ isScanMergeCommitsEnabled: false })).resolves.toEqual({ findings: [] });
    expect(commits.showDiff).not.toHaveBeenCalled();
  });
});
