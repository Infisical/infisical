import { describe, expect, test } from "vitest";

import type { TGatewayAutoUpdate } from "./types";
import {
  getGatewayUpdateState,
  isGatewayCliReleaseVersion,
  normalizeGatewayCliVersion
} from "./utils";

const REPORTED_AT = "2026-12-07T12:00:00Z";

const gateway = ({
  cliVersion = "0.45.19",
  cliVersionReportedAt = REPORTED_AT,
  ...autoUpdate
}: Partial<TGatewayAutoUpdate> & {
  cliVersion?: string | null;
  cliVersionReportedAt?: string | null;
} = {}) => ({
  cliVersion,
  cliVersionReportedAt,
  autoUpdate: {
    mode: "latest" as const,
    pinnedVersion: null,
    organizationEnabled: true,
    targetVersion: "0.45.19",
    status: { state: "idle" as const, version: null, message: null, reportedAt: REPORTED_AT },
    ...autoUpdate
  }
});

const status = (
  state: NonNullable<TGatewayAutoUpdate["status"]>["state"],
  version: string | null = null,
  message: string | null = null
) => ({ state, version, message, reportedAt: REPORTED_AT });

describe("getGatewayUpdateState", () => {
  test("the organization switch wins over a pinned version and the gateway's report", () => {
    expect(
      getGatewayUpdateState(
        gateway({
          organizationEnabled: false,
          mode: "pinned",
          pinnedVersion: "0.45.18",
          targetVersion: null,
          status: status("failed")
        })
      )
    ).toMatchObject({ kind: "organization-off" });
  });

  test("a reporting gateway without an update status needs one manual update", () => {
    expect(getGatewayUpdateState(gateway({ status: null }))).toMatchObject({
      kind: "update-manually"
    });
  });

  test("a gateway on manual updates has no state, whatever it reports", () => {
    expect(getGatewayUpdateState(gateway({ mode: "manual", targetVersion: null }))).toBeNull();
    expect(
      getGatewayUpdateState(
        gateway({
          mode: "manual",
          organizationEnabled: false,
          targetVersion: null,
          status: status("failed", "0.45.20")
        })
      )
    ).toBeNull();
    expect(
      getGatewayUpdateState(gateway({ mode: "manual", targetVersion: null, status: null }))
    ).toBeNull();
  });

  test("a gateway that never connected has no state", () => {
    expect(
      getGatewayUpdateState(gateway({ status: null, cliVersion: null, cliVersionReportedAt: null }))
    ).toBeNull();
  });

  test("updates turned off on the host show the gateway's reason", () => {
    expect(
      getGatewayUpdateState(
        gateway({
          status: status(
            "disabled",
            null,
            "Auto-update is turned off on this host with --auto-update=false"
          )
        })
      )
    ).toEqual({
      kind: "host-off",
      detail: "Auto-update is turned off on this host with --auto-update=false."
    });
  });

  test("a failed update shows the gateway's reason, or names the version itself", () => {
    expect(
      getGatewayUpdateState(
        gateway({
          status: status(
            "failed",
            "0.45.20",
            "Couldn't update to version 0.45.20: checksum mismatch. Trying again in 10m."
          )
        })
      )
    ).toEqual({
      kind: "failed",
      detail: "Couldn't update to version 0.45.20: checksum mismatch. Trying again in 10m."
    });
    expect(getGatewayUpdateState(gateway({ status: status("failed", "0.45.20") }))).toEqual({
      kind: "failed",
      detail: "The update to v0.45.20 failed. The gateway keeps running its previous version."
    });
  });

  test("an update in progress shows the gateway's progress, or names the version itself", () => {
    expect(
      getGatewayUpdateState(
        gateway({
          status: status(
            "pending",
            "0.45.20",
            "Waiting for 2 open connections to close before restarting into version 0.45.20"
          )
        })
      )
    ).toEqual({
      kind: "updating",
      detail: "Waiting for 2 open connections to close before restarting into version 0.45.20."
    });
    expect(getGatewayUpdateState(gateway({ status: status("pending", "0.45.20") }))).toMatchObject({
      kind: "updating",
      detail: expect.stringMatching(/^The gateway is updating to v0\.45\.20\. /)
    });
  });

  test("an idle gateway on its target is up to date", () => {
    expect(getGatewayUpdateState(gateway())).toEqual({ kind: "up-to-date" });
  });

  test("an idle gateway with no known release is up to date", () => {
    expect(getGatewayUpdateState(gateway({ targetVersion: null }))).toMatchObject({
      kind: "up-to-date"
    });
  });

  test("an idle gateway behind its target names the version it updates to", () => {
    expect(getGatewayUpdateState(gateway({ targetVersion: "0.45.20" }))).toEqual({
      kind: "update-pending",
      detail:
        "The gateway starts the update to v0.45.20 on its next check-in, within a few minutes."
    });
  });

  test("a gateway ahead of the latest release stays put, compared numerically", () => {
    expect(
      getGatewayUpdateState(gateway({ cliVersion: "0.45.10", targetVersion: "0.45.9" }))
    ).toMatchObject({ kind: "up-to-date" });
  });

  test("a gateway pinned to the version it runs stays on it", () => {
    expect(
      getGatewayUpdateState(
        gateway({ mode: "pinned", pinnedVersion: "0.45.19", targetVersion: "0.45.19" })
      )
    ).toEqual({ kind: "up-to-date" });
  });

  test("a gateway ahead of its pinned version moves back to it", () => {
    expect(
      getGatewayUpdateState(
        gateway({
          cliVersion: "0.45.20",
          mode: "pinned",
          pinnedVersion: "0.45.10",
          targetVersion: "0.45.10"
        })
      )
    ).toMatchObject({ kind: "update-pending" });
  });
});

describe("gateway CLI version input", () => {
  test.each([
    ["0.45.19", "0.45.19"],
    [" v0.45.19 ", "0.45.19"],
    ["V1.2.3", "1.2.3"]
  ])("normalizes %j", (input, expected) => {
    expect(normalizeGatewayCliVersion(input)).toBe(expected);
  });

  test.each([
    ["0.45.19", true],
    ["1234.1234.123456", true],
    ["0.45", false],
    ["v0.45.19", false],
    ["0.45.19-devel", false],
    ["12345.0.0", false]
  ])("%j is a release version: %j", (input, expected) => {
    expect(isGatewayCliReleaseVersion(input)).toBe(expected);
  });
});
