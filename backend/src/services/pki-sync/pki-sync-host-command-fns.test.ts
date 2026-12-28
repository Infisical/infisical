import { describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { PkiSyncStatus } from "./pki-sync-enums";
import {
  buildHostCommandContext,
  findCertificateThumbprint,
  HOST_COMMAND_TIMEOUT_MS,
  HostCommandFailure,
  HostCommandKind,
  renderHostCommandContext,
  runHostCommand
} from "./pki-sync-host-command-fns";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const run = (execute: () => Promise<never>) =>
  runHostCommand({ kind: HostCommandKind.HealthCheck, syncId: "sync-1", execute });

describe("runHostCommand distinguishes a timeout from an unreachable host", () => {
  test("a deadline enforced outside this process still reports as a timeout", async () => {
    const timeoutMs = HOST_COMMAND_TIMEOUT_MS[HostCommandKind.HealthCheck];
    const result = await run(() => Promise.reject(new Error(`command timed out after ${timeoutMs / 1000}s`)));

    expect(result.status).toBe(PkiSyncStatus.Failed);
    expect(result.exitCode).toBeUndefined();
    expect(result.timedOut).toBe(true);
  });

  test("the gateway's own RPC deadline reports as a timeout too", async () => {
    const result = await run(() => Promise.reject(new Error("SSH exec RPC timed out after 20000ms")));

    expect(result.timedOut).toBe(true);
  });

  test("an SSH connection timeout is unreachable, not a slow command", async () => {
    const result = await run(() =>
      Promise.reject(new Error("SSH Error: Connection timeout. Verify that the SSH server is reachable"))
    );

    expect(result.timedOut).toBe(false);
  });

  test("a fast transport failure is not a timeout, so the remedy stays connectivity", async () => {
    const result = await run(() =>
      Promise.reject(new Error("failed to dial target SSH server: dial tcp 10.0.0.1:22: connect: connection refused"))
    );

    expect(result.status).toBe(PkiSyncStatus.Failed);
    expect(result.timedOut).toBe(false);
  });
});

describe("runHostCommand classifies refusals", () => {
  test("a domain rule violation is a rejection, not an unreachable host", async () => {
    const result = await run(() => Promise.reject(new RuleViolationError({ message: "The KMS key is disabled" })));

    expect(result.failure).toBe(HostCommandFailure.Rejected);
    expect(result.timedOut).toBe(false);
  });
});

describe("{{thumbprint}}", () => {
  test("is the delivered certificate's SHA-1 thumbprint in uppercase hex, and names one certificate", () => {
    const context = buildHostCommandContext({
      kind: HostCommandKind.PostSync,
      command: "Set-RdpCertificate {{thumbprint}}",
      destinationDirectory: "/etc/ssl",
      certificates: [{ paths: ["/etc/ssl/a.pem"], thumbprint: "AB".repeat(20) }]
    });
    expect(renderHostCommandContext("Set-RdpCertificate {{thumbprint}}", context, (value) => `'${value}'`)).toBe(
      `Set-RdpCertificate '${"AB".repeat(20)}'`
    );
    expect(() =>
      buildHostCommandContext({
        kind: HostCommandKind.PostSync,
        command: "Set-RdpCertificate {{thumbprint}}",
        destinationDirectory: "/etc/ssl",
        certificates: [
          { paths: ["/etc/ssl/a.pem"], thumbprint: "AB".repeat(20) },
          { paths: ["/etc/ssl/b.pem"], thumbprint: "CD".repeat(20) }
        ]
      })
    ).toThrow(/\{\{thumbprint\}\}/);
  });

  test("is left out for a certificate that can't be read", () => {
    expect(findCertificateThumbprint("not a certificate")).toBeUndefined();
    expect(findCertificateThumbprint(undefined)).toBeUndefined();
  });
});
