import {
  GatewayAutoUpdateMode,
  GatewayAutoUpdateStatus,
  GatewayCliVersionSchema,
  getAutoUpdateStatusFields,
  getGatewayAutoUpdateSettings,
  pickGatewayCliRelease,
  resolveGatewayAutoUpdateTarget,
  toGatewayAutoUpdateView
} from "./gateway-v2-auto-update-fns";
import {
  GatewayAutoUpdateSettingsInputSchema,
  GatewayHeartbeatAutoUpdateReportSchema
} from "./gateway-v2-auto-update-schemas";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-12-07T12:00:00Z");
const SOAK = 48 * HOUR;

const release = (tag: string, hoursAgo: number, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: new Date(NOW.getTime() - hoursAgo * HOUR).toISOString(),
  ...extra
});

describe("pickGatewayCliRelease", () => {
  test("picks the highest release that has soaked", () => {
    const releases = [release("v0.45.21", 2), release("v0.45.20", 50), release("v0.45.19", 72)];
    expect(pickGatewayCliRelease(releases, NOW, SOAK)).toBe("0.45.20");
  });

  test("compares versions numerically, not by listing order", () => {
    const releases = [release("v0.45.9", 100), release("v0.45.10", 60), release("v0.44.99", 200)];
    expect(pickGatewayCliRelease(releases, NOW, SOAK)).toBe("0.45.10");
  });

  test("skips drafts, prereleases and tags that aren't plain versions", () => {
    const releases = [
      release("v0.46.0", 100, { draft: true }),
      release("v0.45.30", 100, { prerelease: true }),
      release("v0.45.29-rc1", 100),
      release("0.45.28", 100),
      release("v0.45.27", 100)
    ];
    expect(pickGatewayCliRelease(releases, NOW, SOAK)).toBe("0.45.27");
  });

  test("returns null when nothing has soaked or the entries are malformed", () => {
    expect(pickGatewayCliRelease([release("v0.45.21", 1)], NOW, SOAK)).toBeNull();
    expect(pickGatewayCliRelease([{ tag_name: "v0.45.21" }, { published_at: "x" }], NOW, SOAK)).toBeNull();
    expect(pickGatewayCliRelease([], NOW, SOAK)).toBeNull();
  });

  test("skips entries that aren't objects", () => {
    expect(pickGatewayCliRelease([null, "v0.45.21", 7, release("v0.45.20", 72)], NOW, SOAK)).toBe("0.45.20");
  });
});

describe("getGatewayAutoUpdateSettings", () => {
  test("keeps a pinned version only with the pinned mode", () => {
    expect(getGatewayAutoUpdateSettings({ autoUpdateMode: "pinned", autoUpdatePinnedVersion: "0.45.10" })).toEqual({
      mode: GatewayAutoUpdateMode.Pinned,
      pinnedVersion: "0.45.10"
    });
    expect(getGatewayAutoUpdateSettings({ autoUpdateMode: "latest", autoUpdatePinnedVersion: "0.45.10" })).toEqual({
      mode: GatewayAutoUpdateMode.Latest,
      pinnedVersion: null
    });
  });

  test("reads a mode it doesn't know, or a pin with no version, as manual", () => {
    const manual = { mode: GatewayAutoUpdateMode.Manual, pinnedVersion: null };
    expect(getGatewayAutoUpdateSettings({ autoUpdateMode: "nightly", autoUpdatePinnedVersion: null })).toEqual(manual);
    expect(getGatewayAutoUpdateSettings({ autoUpdateMode: "pinned", autoUpdatePinnedVersion: null })).toEqual(manual);
  });
});

describe("resolveGatewayAutoUpdateTarget", () => {
  const gateway = { autoUpdateMode: "latest", autoUpdatePinnedVersion: null };
  const pinned = { autoUpdateMode: "pinned", autoUpdatePinnedVersion: "0.45.10" };
  const manual = { autoUpdateMode: "manual", autoUpdatePinnedVersion: null };

  test("follows the latest release by default", () => {
    expect(resolveGatewayAutoUpdateTarget({ orgAutoUpdateEnabled: true, gateway, latestVersion: "0.45.20" })).toEqual({
      targetVersion: "0.45.20",
      pinned: false
    });
  });

  test("a pinned version wins over the latest release", () => {
    expect(
      resolveGatewayAutoUpdateTarget({ orgAutoUpdateEnabled: true, gateway: pinned, latestVersion: "0.45.20" })
    ).toEqual({ targetVersion: "0.45.10", pinned: true });
  });

  test("manual updates leave no target", () => {
    expect(
      resolveGatewayAutoUpdateTarget({ orgAutoUpdateEnabled: true, gateway: manual, latestVersion: "0.45.20" })
    ).toEqual({ targetVersion: null, pinned: false });
  });

  test("the organization turning it off leaves no target, pinned or not", () => {
    expect(resolveGatewayAutoUpdateTarget({ orgAutoUpdateEnabled: false, gateway, latestVersion: "0.45.20" })).toEqual({
      targetVersion: null,
      pinned: false
    });
    expect(
      resolveGatewayAutoUpdateTarget({ orgAutoUpdateEnabled: false, gateway: pinned, latestVersion: "0.45.20" })
    ).toEqual({ targetVersion: null, pinned: false });
  });

  test("no known release leaves no target", () => {
    expect(resolveGatewayAutoUpdateTarget({ orgAutoUpdateEnabled: true, gateway, latestVersion: null })).toEqual({
      targetVersion: null,
      pinned: false
    });
  });
});

describe("toGatewayAutoUpdateView", () => {
  const base = {
    autoUpdateMode: "latest",
    autoUpdatePinnedVersion: null,
    autoUpdateStatus: null,
    autoUpdateStatusVersion: null,
    autoUpdateStatusMessage: null,
    autoUpdateStatusReportedAt: null
  };

  test("has no status for a gateway that never reported one", () => {
    expect(toGatewayAutoUpdateView({ gateway: base, orgAutoUpdateEnabled: true, latestVersion: "0.45.20" })).toEqual({
      mode: GatewayAutoUpdateMode.Latest,
      pinnedVersion: null,
      organizationEnabled: true,
      targetVersion: "0.45.20",
      status: null
    });
  });

  test("returns the reported status", () => {
    const reportedAt = new Date("2026-12-07T11:00:00Z");
    const view = toGatewayAutoUpdateView({
      gateway: {
        ...base,
        autoUpdateStatus: "failed",
        autoUpdateStatusVersion: "0.45.20",
        autoUpdateStatusMessage: "checksum mismatch",
        autoUpdateStatusReportedAt: reportedAt
      },
      orgAutoUpdateEnabled: true,
      latestVersion: "0.45.20"
    });
    expect(view.status).toEqual({
      state: GatewayAutoUpdateStatus.Failed,
      version: "0.45.20",
      message: "checksum mismatch",
      reportedAt
    });
  });

  test("drops a stored status it doesn't recognize", () => {
    const view = toGatewayAutoUpdateView({
      gateway: { ...base, autoUpdateStatus: "scheduled", autoUpdateStatusReportedAt: new Date() },
      orgAutoUpdateEnabled: true,
      latestVersion: null
    });
    expect(view.status).toBeNull();
  });
});

describe("getAutoUpdateStatusFields", () => {
  test("clears every field when the gateway sent no report", () => {
    expect(getAutoUpdateStatusFields(undefined)).toEqual({
      autoUpdateStatus: null,
      autoUpdateStatusVersion: null,
      autoUpdateStatusMessage: null,
      autoUpdateStatusReportedAt: null
    });
  });

  test("stores the report with the time it arrived", () => {
    const fields = getAutoUpdateStatusFields({ status: GatewayAutoUpdateStatus.Pending, version: "0.45.20" });
    expect(fields.autoUpdateStatus).toBe("pending");
    expect(fields.autoUpdateStatusVersion).toBe("0.45.20");
    expect(fields.autoUpdateStatusMessage).toBeNull();
    expect(fields.autoUpdateStatusReportedAt).toBeInstanceOf(Date);
  });

  test("drops credentials from URLs in the message", () => {
    const fields = getAutoUpdateStatusFields({
      status: GatewayAutoUpdateStatus.Failed,
      version: "0.45.20",
      message:
        'Couldn\'t update to version 0.45.20: Get "https://mirror-user:p@ss@mirror.example.com/v0.45.20/checksums.txt": EOF, then https://token@mirror.example.com/v0.45.20 returned HTTP 404.'
    });
    expect(fields.autoUpdateStatusMessage).toBe(
      'Couldn\'t update to version 0.45.20: Get "https://mirror.example.com/v0.45.20/checksums.txt": EOF, then https://mirror.example.com/v0.45.20 returned HTTP 404.'
    );
  });
});

describe("GatewayCliVersionSchema", () => {
  test("accepts release versions only", () => {
    expect(GatewayCliVersionSchema.safeParse(" 0.45.19 ").success).toBe(true);
    for (const value of ["v0.45.19", "0.45", "0.45.19-rc1", "../0.45.19", "latest", "devel"]) {
      expect(GatewayCliVersionSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe("GatewayHeartbeatAutoUpdateReportSchema", () => {
  test("parses a valid report", () => {
    expect(
      GatewayHeartbeatAutoUpdateReportSchema.parse({ status: "pending", version: "0.45.20", message: "downloading" })
    ).toEqual({ status: "pending", version: "0.45.20", message: "downloading" });
  });

  test("drops a report it can't read instead of failing the heartbeat", () => {
    expect(GatewayHeartbeatAutoUpdateReportSchema.parse({ status: "scheduled" })).toBeUndefined();
    expect(GatewayHeartbeatAutoUpdateReportSchema.parse({ status: "idle", version: "../../x" })).toBeUndefined();
    expect(GatewayHeartbeatAutoUpdateReportSchema.parse({ status: "idle", message: "x".repeat(1001) })).toBeUndefined();
    expect(GatewayHeartbeatAutoUpdateReportSchema.parse(undefined)).toBeUndefined();
  });
});

describe("GatewayAutoUpdateSettingsInputSchema", () => {
  test("takes a release version with the pinned mode only", () => {
    expect(GatewayAutoUpdateSettingsInputSchema.parse({ mode: "manual" })).toEqual({ mode: "manual" });
    expect(GatewayAutoUpdateSettingsInputSchema.parse({ mode: "pinned", pinnedVersion: " 0.45.19 " })).toEqual({
      mode: "pinned",
      pinnedVersion: "0.45.19"
    });
    expect(GatewayAutoUpdateSettingsInputSchema.safeParse({ mode: "pinned" }).success).toBe(false);
    expect(GatewayAutoUpdateSettingsInputSchema.safeParse({ mode: "pinned", pinnedVersion: "v0.45.19" }).success).toBe(
      false
    );
    expect(GatewayAutoUpdateSettingsInputSchema.safeParse({ mode: "nightly" }).success).toBe(false);
  });
});
