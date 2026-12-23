import { parseCliReleaseVersion } from "@app/lib/cli-version/cli-version-fns";
import { request } from "@app/lib/config/request";

import { TCliRelease, TReleaseClient } from "../../services/dependencies";

const LATEST_RELEASE_URL = "https://api.github.com/repos/Infisical/infisical/releases/latest";
const CLI_RELEASES_URL = "https://api.github.com/repos/Infisical/cli/releases";
// The newest page is enough: it holds months of releases, and a gateway older than all of them is recommended an
// update either way, since its version was superseded before the oldest release on the page came out.
const CLI_RELEASES_PAGE_SIZE = 100;
const REQUEST_OPTIONS = { headers: { Accept: "application/vnd.github+json" }, timeout: 10_000 };

// The CLI's own update check treats a release whose notes contain this marker as urgent and prompts right away.
const CLI_URGENT_RELEASE_MARKER = "#urgent";

// Only plain vX.Y.Z tags: a draft, a prerelease or another release line in the repository isn't a CLI release a
// gateway can update to.
const toCliRelease = (release: unknown): TCliRelease[] => {
  if (!release || typeof release !== "object") return [];

  const { tag_name: tagName, published_at: publishedAt, draft, prerelease, body } = release as Record<string, unknown>;
  if (draft !== false || prerelease !== false) return [];
  if (typeof tagName !== "string" || typeof publishedAt !== "string") return [];

  const version = tagName.startsWith("v") ? tagName.slice(1) : "";
  const publishedAtMs = Date.parse(publishedAt);
  if (!parseCliReleaseVersion(version) || Number.isNaN(publishedAtMs)) return [];

  return [
    {
      version,
      publishedAt: new Date(publishedAtMs).toISOString(),
      isUrgent: typeof body === "string" && body.includes(CLI_URGENT_RELEASE_MARKER)
    }
  ];
};

export class GitHubReleaseClient implements TReleaseClient {
  // eslint-disable-next-line class-methods-use-this
  async findLatestPlatformTag(): Promise<string | null> {
    const { data } = await request.get<{ tag_name?: unknown }>(LATEST_RELEASE_URL, REQUEST_OPTIONS);
    return typeof data.tag_name === "string" ? data.tag_name : null;
  }

  // eslint-disable-next-line class-methods-use-this
  async listCliReleases(): Promise<TCliRelease[]> {
    const { data } = await request.get<unknown>(CLI_RELEASES_URL, {
      ...REQUEST_OPTIONS,
      params: { per_page: CLI_RELEASES_PAGE_SIZE }
    });
    return Array.isArray(data) ? data.flatMap(toCliRelease) : [];
  }
}
