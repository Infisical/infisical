import { request } from "@app/lib/config/request";

import { GitHubReleaseClient } from "./client";

vi.mock("@app/lib/config/request", () => ({ request: { get: vi.fn() } }));

const answer = (data: unknown) => vi.mocked(request).get.mockResolvedValueOnce({ data });

const release = (overrides: Record<string, unknown> = {}) => ({
  tag_name: "v0.45.21",
  published_at: "2026-12-11T17:03:52Z",
  draft: false,
  prerelease: false,
  ...overrides
});

describe("GitHubReleaseClient.findLatestPlatformTag", () => {
  test("should return the tag as GitHub names it", async () => {
    answer({ tag_name: "v0.163.0" });
    expect(await new GitHubReleaseClient().findLatestPlatformTag()).toBe("v0.163.0");
  });

  test("should return null when the response has no tag", async () => {
    answer({ message: "Not Found" });
    expect(await new GitHubReleaseClient().findLatestPlatformTag()).toBeNull();
  });
});

describe("GitHubReleaseClient.listCliReleases", () => {
  test("should keep published releases with plain version tags", async () => {
    answer([release(), release({ tag_name: "v0.45.20", published_at: "2026-12-09T10:00:00Z" })]);

    expect(await new GitHubReleaseClient().listCliReleases()).toEqual([
      { version: "0.45.21", publishedAt: "2026-12-11T17:03:52.000Z", isUrgent: false },
      { version: "0.45.20", publishedAt: "2026-12-09T10:00:00.000Z", isUrgent: false }
    ]);
  });

  test("should mark a release urgent when its notes carry the CLI's #urgent marker", async () => {
    answer([
      release({ body: "Fixes a gateway crash.\n\n#urgent" }),
      release({ body: "Fixes a typo." }),
      release({ body: null })
    ]);

    const releases = await new GitHubReleaseClient().listCliReleases();

    expect(releases.map(({ isUrgent }) => isUrgent)).toEqual([true, false, false]);
  });

  test("should drop drafts, prereleases, other tags and malformed entries", async () => {
    answer([
      release({ draft: true }),
      release({ prerelease: true }),
      release({ tag_name: "gateway-v1.0.0" }),
      release({ tag_name: "v0.46.0-rc1" }),
      release({ published_at: null }),
      release({ published_at: "yesterday" }),
      release({ draft: undefined }),
      null,
      "v0.45.21"
    ]);

    expect(await new GitHubReleaseClient().listCliReleases()).toEqual([]);
  });

  test.each([{ message: "API rate limit exceeded" }, undefined])(
    "should return nothing for a response that isn't a list: %s",
    async (data) => {
      answer(data);
      expect(await new GitHubReleaseClient().listCliReleases()).toEqual([]);
    }
  );
});
