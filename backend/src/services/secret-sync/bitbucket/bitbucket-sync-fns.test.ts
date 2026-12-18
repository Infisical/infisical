/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { AxiosError, AxiosResponse } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

// `vi.mock` factories are hoisted above imports, so the spies they reference must come from `vi.hoisted`.
const { requestMock } = vi.hoisted(() => ({
  requestMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }
}));

vi.mock("@app/lib/config/request", () => ({ request: requestMock }));
vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
vi.mock("@app/domains/platform/app-connections/ce/module", () => ({
  bitbucketAuthHeader: (email: string, apiToken: string) =>
    `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`
}));
// A key schema of "INF_{{secretKey}}" owns every key starting with "INF_"; without one, every key
vi.mock("@app/services/secret-sync/secret-sync-fns", () => ({
  matchesSchema: (key: string, _environment: string, schema?: string) =>
    !schema || key.startsWith(schema.replace("{{secretKey}}", ""))
}));
vi.mock("../secret-sync-maps", () => ({ SECRET_SYNC_NAME_MAP: { bitbucket: "Bitbucket" } }));

/* eslint-disable import/first */
import { logger } from "@app/lib/logger";

import { SecretSyncError } from "../secret-sync-errors";
import { BitbucketSyncFns } from "./bitbucket-sync-fns";
/* eslint-enable import/first */

const API = "https://api.bitbucket.org";
const ENV_UUID = "{5b2e7c1a-0f4d-4d8e-9a51-6c3f2b8e1d70}";
const OTHER_HOST = "bitbucket-internal.example.com";

const listPath = (environmentId?: string) =>
  environmentId
    ? `/2.0/repositories/acme/api/deployments_config/environments/${environmentId}/variables/`
    : "/2.0/repositories/acme/api/pipelines_config/variables/";

type TNextLink = (ctx: { page: number; pagelen: number; url: URL; hasMore: boolean }) => string | undefined;

const axiosErrorWithStatus = (status: number, data?: unknown) =>
  new AxiosError("Request failed", undefined, undefined, undefined, { status, data, headers: {} } as AxiosResponse);

// Answers like Bitbucket: 10 variables per page unless pagelen asks for more (capped at maxPagelen), an absolute next
// link while values remain, secured values left out of lists, and 409 on a duplicate key
const fakeBitbucket = ({
  keys,
  environmentId,
  maxPagelen = 100,
  next
}: {
  keys: string[];
  environmentId?: string;
  maxPagelen?: number;
  next?: TNextLink;
}) => {
  const variables = keys.map((key, i) => ({
    uuid: `{00000000-0000-4000-8000-${String(i).padStart(12, "0")}}`,
    key,
    value: `old-${key}`
  }));
  const path = listPath(environmentId);
  const indexOf = (rawUrl: string) =>
    variables.findIndex(({ uuid }) => decodeURIComponent(new URL(rawUrl).pathname) === `${path}${uuid}`);

  requestMock.get.mockImplementation(async (rawUrl: string) => {
    const url = new URL(rawUrl);
    if (decodeURIComponent(url.pathname) !== path) throw axiosErrorWithStatus(404, { error: { message: "Not found" } });
    const page = Number(url.searchParams.get("page") ?? 1);
    const pagelen = Math.min(Number(url.searchParams.get("pagelen") ?? 10), maxPagelen);
    const hasMore = page * pagelen < variables.length;
    const defaultLink = hasMore ? `${API}${url.pathname}?page=${page + 1}&pagelen=${pagelen}` : undefined;
    const link = next ? next({ page, pagelen, url, hasMore }) : defaultLink;
    return {
      data: {
        page,
        pagelen,
        size: variables.length,
        values: variables
          .slice((page - 1) * pagelen, page * pagelen)
          .map(({ uuid, key }) => ({ type: "pipeline_variable", uuid, key, secured: true })),
        ...(link ? { next: link } : {})
      }
    };
  });
  requestMock.post.mockImplementation(async (_url: string, body: { key: string; value: string }) => {
    if (variables.some(({ key }) => key === body.key)) {
      throw axiosErrorWithStatus(409, {
        error: { message: "Conflict", data: { key: "variable-service.variable.duplicate" } }
      });
    }
    variables.push({ uuid: `{new-${body.key}}`, key: body.key, value: body.value });
    return { data: {} };
  });
  requestMock.put.mockImplementation(async (rawUrl: string, body: { value: string }) => {
    const i = indexOf(rawUrl);
    if (i < 0) throw axiosErrorWithStatus(404, { error: { message: "Not found" } });
    variables[i].value = body.value;
    return { data: {} };
  });
  requestMock.delete.mockImplementation(async (rawUrl: string) => {
    const i = indexOf(rawUrl);
    if (i < 0) throw axiosErrorWithStatus(404, { error: { message: "Not found" } });
    variables.splice(i, 1);
    return { data: {} };
  });

  return {
    keys: () => variables.map(({ key }) => key),
    valueOf: (key: string) => variables.find((variable) => variable.key === key)?.value
  };
};

const syncWith = ({
  environmentId,
  keySchema = "INF_{{secretKey}}",
  disableSecretDeletion = false
}: {
  environmentId?: string;
  keySchema?: string;
  disableSecretDeletion?: boolean;
}) =>
  ({
    id: "sync-id",
    destination: "bitbucket",
    connection: { credentials: { email: "ci@acme.test", apiToken: "ATATT-token" } },
    destinationConfig: { workspaceSlug: "acme", repositorySlug: "api", ...(environmentId ? { environmentId } : {}) },
    environment: { slug: "prod" },
    syncOptions: { disableSecretDeletion, keySchema }
  }) as any;

const payloadOf = (secrets: Record<string, string>) =>
  ({
    flatten: () => Object.fromEntries(Object.entries(secrets).map(([key, value]) => [key, { value }]))
  }) as any;

const unmanaged = (count: number) => Array.from({ length: count }, (_, i) => `OTHER_${String(i + 1).padStart(4, "0")}`);
const listedUrls = () => requestMock.get.mock.calls.map(([url]) => url as string);
const writeCount = () =>
  requestMock.post.mock.calls.length + requestMock.put.mock.calls.length + requestMock.delete.mock.calls.length;

const failureOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as SecretSyncError;
  }
  throw new Error("expected the call to fail");
};
const messageOf = (error: SecretSyncError) => (error.error as Error).message;

describe("BitbucketSyncFns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe.each([
    { endpoint: "repository variables", environmentId: undefined, kind: "pipeline" },
    { endpoint: "deployment environment variables", environmentId: ENV_UUID, kind: "deployment" }
  ])("$endpoint", ({ environmentId, kind }) => {
    it("updates managed variables on page 2 in place instead of creating them again", async () => {
      const bitbucket = fakeBitbucket({
        keys: [...unmanaged(10), "INF_DB_URL", "INF_TOKEN"],
        environmentId,
        maxPagelen: 10
      });

      await BitbucketSyncFns.syncSecrets(
        syncWith({ environmentId }),
        payloadOf({ INF_DB_URL: "new-db", INF_TOKEN: "new-token" })
      );

      expect(requestMock.post).not.toHaveBeenCalled();
      expect(requestMock.put).toHaveBeenCalledTimes(2);
      expect(bitbucket.valueOf("INF_DB_URL")).toBe("new-db");
      expect(bitbucket.valueOf("INF_TOKEN")).toBe("new-token");
      expect(bitbucket.keys()).toHaveLength(12);
      expect(listedUrls().some((url) => url.includes("page=2"))).toBe(true);
    });

    it("deletes a managed variable that only appears on page 2 and leaves the others", async () => {
      const bitbucket = fakeBitbucket({
        keys: [...unmanaged(10), "INF_KEEP", "INF_GONE"],
        environmentId,
        maxPagelen: 10
      });

      await BitbucketSyncFns.syncSecrets(syncWith({ environmentId }), payloadOf({ INF_KEEP: "kept" }));

      expect(bitbucket.keys()).toEqual([...unmanaged(10), "INF_KEEP"]);
      expect(requestMock.delete).toHaveBeenCalledTimes(1);
    });

    it("removes managed variables from every page", async () => {
      const bitbucket = fakeBitbucket({
        keys: [...unmanaged(10), "INF_DB_URL", "INF_TOKEN"],
        environmentId,
        maxPagelen: 10
      });

      await BitbucketSyncFns.removeSecrets(
        syncWith({ environmentId }),
        payloadOf({ INF_DB_URL: "new-db", INF_TOKEN: "new-token" })
      );

      expect(bitbucket.keys()).toEqual(unmanaged(10));
    });

    it.each([
      {
        target: "another host",
        reason: "other-host",
        next: (({ page, pagelen }) =>
          `https://${OTHER_HOST}/rest/2.0/variables?page=${page + 1}&pagelen=${pagelen}`) as TNextLink
      },
      { target: "the page it just read", reason: "repeated-page", next: (({ url }) => url.href) as TNextLink }
    ])("writes nothing and never follows a next link to $target", async ({ next, reason }) => {
      const bitbucket = fakeBitbucket({
        keys: [...unmanaged(10), "INF_DB_URL"],
        environmentId,
        maxPagelen: 10,
        next
      });

      const error = await failureOf(
        BitbucketSyncFns.syncSecrets(syncWith({ environmentId }), payloadOf({ INF_DB_URL: "new-db" }))
      );

      expect(error).toBeInstanceOf(SecretSyncError);
      expect(messageOf(error)).toContain("invalid link to the next page");
      expect(messageOf(error)).toContain(`${kind} variables of repository 'acme/api'`);
      expect(messageOf(error)).not.toContain(OTHER_HOST);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`[reason=${reason}]`));
      expect(listedUrls()).toHaveLength(1);
      expect(writeCount()).toBe(0);
      expect(bitbucket.valueOf("INF_DB_URL")).toBe("old-INF_DB_URL");
    });

    it("refuses more than 5,000 variables after 50 pages and writes nothing", async () => {
      fakeBitbucket({ keys: [...unmanaged(5000), "INF_LAST"], environmentId });

      const error = await failureOf(
        BitbucketSyncFns.syncSecrets(syncWith({ environmentId }), payloadOf({ INF_LAST: "new-last" }))
      );

      expect(error).toBeInstanceOf(SecretSyncError);
      expect(messageOf(error)).toContain(`more than 5,000 Bitbucket ${kind} variables`);
      expect(requestMock.get).toHaveBeenCalledTimes(50);
      expect(writeCount()).toBe(0);
    });

    it("reads exactly 5,000 variables and updates the last one", async () => {
      const bitbucket = fakeBitbucket({ keys: [...unmanaged(4999), "INF_LAST"], environmentId });

      await BitbucketSyncFns.syncSecrets(
        syncWith({ environmentId, disableSecretDeletion: true }),
        payloadOf({ INF_LAST: "new-last" })
      );

      expect(requestMock.get).toHaveBeenCalledTimes(50);
      expect(requestMock.post).not.toHaveBeenCalled();
      expect(bitbucket.valueOf("INF_LAST")).toBe("new-last");
    });
  });

  it("asks for 100 variables per page and follows next until the last page", async () => {
    const bitbucket = fakeBitbucket({ keys: [...unmanaged(248), "INF_A", "INF_B"] });

    await BitbucketSyncFns.syncSecrets(
      syncWith({ disableSecretDeletion: true }),
      payloadOf({ INF_A: "new-a", INF_B: "new-b" })
    );

    expect(listedUrls()).toHaveLength(3);
    expect(listedUrls()[0]).toContain("pagelen=100");
    expect(requestMock.post).not.toHaveBeenCalled();
    expect(bitbucket.valueOf("INF_A")).toBe("new-a");
    expect(bitbucket.valueOf("INF_B")).toBe("new-b");
  });

  it("stops at an empty page even when Bitbucket still sends a next link", async () => {
    const bitbucket = fakeBitbucket({
      keys: [...unmanaged(14), "INF_A"],
      next: ({ page, pagelen, url }) => `${API}${url.pathname}?page=${page + 1}&pagelen=${pagelen}`
    });

    await BitbucketSyncFns.syncSecrets(syncWith({ disableSecretDeletion: true }), payloadOf({ INF_A: "new-a" }));

    expect(listedUrls()).toHaveLength(2);
    expect(bitbucket.valueOf("INF_A")).toBe("new-a");
  });
});
