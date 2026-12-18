import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { BadRequestError } from "@app/lib/errors";

import { PamRecordingStorageBackend } from "./pam-recording-enums";
import { assertPostgresRecordingQuota, recordsToPostgres } from "./pam-recording-quota-fns";

const config = { isCloud: true };

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => config
}));

const ORG = { id: "org-1", rootOrgId: "org-1" };
const GB = 1_000_000_000;

const postgresAccount = {
  templateSettings: { recordingStorageBackend: PamRecordingStorageBackend.Postgres },
  settingsOverrides: null,
  recordingConnectionId: null,
  templateRecordingConnectionId: null
};

const s3Account = {
  templateSettings: {
    recordingStorageBackend: PamRecordingStorageBackend.AwsS3,
    recordingS3Config: { bucket: "recordings", region: "us-east-1" }
  },
  settingsOverrides: null,
  recordingConnectionId: null,
  templateRecordingConnectionId: "connection-1"
};

const setup = (
  capGb: number | null | undefined,
  usedBytes: number,
  live: { cap?: number | null; count?: number } = {}
) => {
  const licenseService = new FakeLicenseService().setPlan(ORG.id, {
    pamPostgresRecordingStorageGbPerOrgLimit: capGb,
    pamActivePostgresRecordingSessionsPerOrgLimit: live.cap
  });
  const sumPostgresBytesInOrgTree = vi.fn().mockResolvedValue(usedBytes);
  const countLivePostgresRecordingInOrgTree = vi.fn().mockResolvedValue(live.count ?? 0);
  const store = new Map<string, string>();
  const keyStore = {
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItemWithExpiry: vi.fn(async (key: string, _ttl: number | string, value: string | number | Buffer) => {
      store.set(key, String(value));
      return "OK" as const;
    })
  };
  return {
    sumPostgresBytesInOrgTree,
    countLivePostgresRecordingInOrgTree,
    check: (account: typeof postgresAccount | typeof s3Account) =>
      assertPostgresRecordingQuota(
        {
          licenseService,
          pamSessionEventChunkDAL: { sumPostgresBytesInOrgTree },
          pamSessionDAL: { countLivePostgresRecordingInOrgTree },
          keyStore
        },
        account as never,
        ORG
      )
  };
};

describe("recordsToPostgres", () => {
  test("a Postgres template records into Postgres", () => {
    expect(recordsToPostgres(postgresAccount as never)).toBe(true);
  });

  test("a template without settings records into Postgres", () => {
    expect(recordsToPostgres({ ...postgresAccount, templateSettings: null } as never)).toBe(true);
  });

  test("a complete external location records outside Postgres", () => {
    expect(recordsToPostgres(s3Account as never)).toBe(false);
  });

  test("an external backend without a connection falls back to Postgres", () => {
    expect(recordsToPostgres({ ...s3Account, templateRecordingConnectionId: null } as never)).toBe(true);
  });

  test("an external backend without a location falls back to Postgres", () => {
    expect(
      recordsToPostgres({
        ...s3Account,
        templateSettings: { recordingStorageBackend: PamRecordingStorageBackend.AwsS3 }
      } as never)
    ).toBe(true);
  });
});

describe("assertPostgresRecordingQuota", () => {
  beforeEach(() => {
    config.isCloud = true;
  });

  test("allows a session while the org is under its quota", async () => {
    const { check } = setup(10, 9 * GB);
    await expect(check(postgresAccount)).resolves.toBeUndefined();
  });

  test("refuses a new session once the org has used its quota", async () => {
    const { check } = setup(10, 10 * GB);
    await expect(check(postgresAccount)).rejects.toThrow(BadRequestError);
    await expect(check(postgresAccount)).rejects.toThrow("10 GB of session recording storage");
  });

  test("never counts storage for an account recording to an external location", async () => {
    const { check, sumPostgresBytesInOrgTree } = setup(10, 100 * GB);
    await expect(check(s3Account)).resolves.toBeUndefined();
    expect(sumPostgresBytesInOrgTree).not.toHaveBeenCalled();
  });

  test("a plan without the cap leaves the org uncapped and skips the sum", async () => {
    const { check, sumPostgresBytesInOrgTree } = setup(undefined, 100 * GB);
    await expect(check(postgresAccount)).resolves.toBeUndefined();
    expect(sumPostgresBytesInOrgTree).not.toHaveBeenCalled();
  });

  test("self-hosted instances are never capped", async () => {
    config.isCloud = false;
    const { check, sumPostgresBytesInOrgTree } = setup(1, 100 * GB);
    await expect(check(postgresAccount)).resolves.toBeUndefined();
    expect(sumPostgresBytesInOrgTree).not.toHaveBeenCalled();
  });

  test("refuses a new session once the org has the maximum of live recording sessions", async () => {
    const { check } = setup(10, 0, { cap: 200, count: 200 });
    await expect(check(postgresAccount)).rejects.toThrow("maximum of 200 sessions recording to Infisical");
  });

  test("allows a session below the live recording cap even with no storage quota", async () => {
    const { check, countLivePostgresRecordingInOrgTree } = setup(undefined, 0, { cap: 200, count: 199 });
    await expect(check(postgresAccount)).resolves.toBeUndefined();
    expect(countLivePostgresRecordingInOrgTree).toHaveBeenCalledWith(ORG.rootOrgId);
  });

  test("never counts live sessions for an account recording to an external location", async () => {
    const { check, countLivePostgresRecordingInOrgTree } = setup(10, 0, { cap: 1, count: 5 });
    await expect(check(s3Account)).resolves.toBeUndefined();
    expect(countLivePostgresRecordingInOrgTree).not.toHaveBeenCalled();
  });

  test("never reveals the org's usage in the error details", async () => {
    const storage = await setup(10, 12 * GB)
      .check(postgresAccount)
      .catch((err: BadRequestError) => err);
    expect(Object.keys((storage as BadRequestError).details as object).sort()).toEqual(["limit", "max"]);
    const live = await setup(undefined, 0, { cap: 5, count: 7 })
      .check(postgresAccount)
      .catch((err: BadRequestError) => err);
    expect(Object.keys((live as BadRequestError).details as object).sort()).toEqual(["limit", "max"]);
  });

  test("reuses the cached org total instead of re-summing every chunk", async () => {
    const { check, sumPostgresBytesInOrgTree } = setup(10, 1 * GB);
    await check(postgresAccount);
    await check(postgresAccount);
    expect(sumPostgresBytesInOrgTree).toHaveBeenCalledTimes(1);
  });
});
