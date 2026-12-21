import { beforeEach, describe, expect, test, vi } from "vitest";

import { GitHubSecretScanningFactory } from "./github-secret-scanning-factory";

const request = vi.fn();

vi.mock("./github-secret-scanning-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getGitHubRadarInstallationOctokit: async () => ({ request })
}));

const INSTALLATION_ID = "100";

const getResourceName = () =>
  GitHubSecretScanningFactory({} as never).getResourceName(
    { connection: { credentials: { installationId: INSTALLATION_ID } } } as never,
    "42",
    true
  );

const notFound = Object.assign(new Error("Not Found"), { status: 404 });

const respond = (installation: { id: number } | Error) =>
  request.mockImplementation(async (route: string) => {
    if (route === "GET /repositories/{repository_id}") {
      return { data: { full_name: "acme/renamed", name: "renamed", owner: { login: "acme" } } };
    }
    if (installation instanceof Error) throw installation;
    return { data: installation };
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GitHub getResourceName", () => {
  test("returns the current name of a repository in the installation", async () => {
    respond({ id: Number(INSTALLATION_ID) });

    await expect(getResourceName()).resolves.toBe("acme/renamed");
    expect(request).toHaveBeenCalledWith("GET /repos/{owner}/{repo}/installation", { owner: "acme", repo: "renamed" });
  });

  test.each([
    ["a public repository that no installation holds", notFound],
    ["a public repository that another installation holds", { id: 999 }]
  ])("leaves out %s, which the installation token can still read", async (_name, installation) => {
    respond(installation);

    await expect(getResourceName()).resolves.toBeUndefined();
  });

  test("leaves out a repository the installation token can't read", async () => {
    request.mockRejectedValue(notFound);

    await expect(getResourceName()).resolves.toBeUndefined();
  });
});
