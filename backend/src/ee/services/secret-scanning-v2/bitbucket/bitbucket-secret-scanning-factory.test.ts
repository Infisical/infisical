import { AxiosError } from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { BitbucketSecretScanningFactory } from "./bitbucket-secret-scanning-factory";

type TRequestConfig = { params?: { path?: string } };

const requestGet = vi.fn<(url: string, config?: TRequestConfig) => Promise<{ data: unknown }>>();

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { get: (url: string, config?: TRequestConfig) => requestGet(url, config) }
}));

const scanContent = vi.fn<(content: string, configPath?: string) => Promise<Record<string, unknown>[]>>();

vi.mock("@app/ee/services/secret-scanning/secret-scanning-queue/secret-scanning-fns", () => ({
  scanContentAndGetFindings: (content: string, configPath?: string) => scanContent(content, configPath)
}));

const loggerWarn = vi.fn<(message: string) => void>();

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: (message: string) => loggerWarn(message), error: vi.fn() }
}));

const COMMIT_HASH = "a".repeat(40);
const REPOSITORY = "acme/api";
const PATCH = ["@@ -0,0 +1,1 @@", "+token=secretvalue"].join("\n");

const scanPush = () => {
  const { getDiffScanFindingsPayload } = BitbucketSecretScanningFactory();

  return getDiffScanFindingsPayload({
    dataSource: {
      config: { isScanMergeCommitsEnabled: true },
      connection: { credentials: { email: "dev@acme.test", apiToken: "token" } }
    },
    resourceName: REPOSITORY,
    payload: {
      repository: { full_name: REPOSITORY },
      push: {
        changes: [
          {
            commits: [
              {
                hash: COMMIT_HASH,
                message: "add files",
                date: "2026-01-01T00:00:00Z",
                author: { raw: "Dev <dev@acme.test>" }
              }
            ]
          }
        ]
      }
    }
  } as unknown as Parameters<typeof getDiffScanFindingsPayload>[0]);
};

describe("Bitbucket diff scan", () => {
  beforeEach(() => {
    requestGet.mockReset();
    scanContent.mockReset();
    loggerWarn.mockReset();

    scanContent.mockResolvedValue([
      { RuleID: "generic-api-key", StartLine: 2, EndLine: 2, StartColumn: 1, Secret: "secretvalue", Attributes: {} }
    ]);
  });

  test("skips a file whose diff is over the limit and still scans the push's other files", async () => {
    requestGet.mockImplementation(async (url, config) => {
      if (url.includes("/diffstat/")) {
        return {
          data: {
            values: [
              { status: "added", new: { path: "dump.sql" } },
              { status: "modified", new: { path: "config.env" } }
            ]
          }
        };
      }

      if (config?.params?.path === "dump.sql") {
        throw new AxiosError("maxContentLength size of 10485760 exceeded", AxiosError.ERR_BAD_RESPONSE);
      }

      return { data: PATCH };
    });

    const result = await scanPush();

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].fingerprint).toContain(`${COMMIT_HASH}:config.env:`);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0][0]).toContain("[file=dump.sql]");
  });

  test("still fails the scan on any other error fetching a file's diff", async () => {
    requestGet.mockImplementation(async (url) => {
      if (url.includes("/diffstat/")) {
        return { data: { values: [{ status: "added", new: { path: "config.env" } }] } };
      }

      throw new AxiosError("Request failed with status code 401", AxiosError.ERR_BAD_REQUEST);
    });

    await expect(scanPush()).rejects.toThrow("Request failed with status code 401");
  });
});
