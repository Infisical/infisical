import { describe, expect, test } from "vitest";

import {
  matchReservedCopiesToSourceVersions,
  PinTwinSkipReason,
  TPinCandidate,
  TReservedCopy
} from "./pin-replicated-imports";

const cipher = (value: string) => Buffer.from(value);

const copy = (key: string, value: string | null, parentVersionIds: string[] = []): TReservedCopy => ({
  key,
  encryptedValue: value === null ? null : cipher(value),
  parentVersionIds
});

const candidate = (
  secretId: string,
  version: number,
  key: string,
  value: string | null,
  secretVersionId = `${secretId}-v${version}`
): TPinCandidate => ({
  secretId,
  secretVersionId,
  version,
  key,
  encryptedValue: value === null ? null : cipher(value)
});

describe("matching a reserved folder's copies to the versions a pinned twin holds", () => {
  test("pins the version a copy was made from, even when the ciphertext no longer matches", () => {
    // Setup
    const copies = [copy("API_KEY", "re-encrypted", ["api-key-v2"])];
    const candidates = [candidate("api-key", 1, "API_KEY", "one"), candidate("api-key", 2, "API_KEY", "two")];

    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies,
      candidates,
      liveSourceSecrets: [{ secretId: "api-key", key: "API_KEY" }]
    });

    // Assert
    expect(result).toEqual({ pins: [{ secretId: "api-key", secretVersionId: "api-key-v2" }] });
  });

  test("pins the older version a copy still holds when the source has moved on, so an unapproved value is not pinned", () => {
    // Setup
    const copies = [copy("API_KEY", "approved")];
    const candidates = [
      candidate("api-key", 1, "API_KEY", "approved"),
      candidate("api-key", 2, "API_KEY", "waiting-for-approval")
    ];

    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies,
      candidates,
      liveSourceSecrets: [{ secretId: "api-key", key: "API_KEY" }]
    });

    // Assert
    expect(result).toEqual({ pins: [{ secretId: "api-key", secretVersionId: "api-key-v1" }] });
  });

  test("pins the newest of several versions that hold the copy's ciphertext", () => {
    // Setup
    const copies = [copy("API_KEY", "same")];
    const candidates = [candidate("api-key", 1, "API_KEY", "same"), candidate("api-key", 2, "API_KEY", "same")];

    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies,
      candidates,
      liveSourceSecrets: [{ secretId: "api-key", key: "API_KEY" }]
    });

    // Assert
    expect(result).toEqual({ pins: [{ secretId: "api-key", secretVersionId: "api-key-v2" }] });
  });

  test("matches a copy with no value to a version with no value", () => {
    // Setup
    const copies = [copy("EMPTY", null)];
    const candidates = [candidate("empty", 1, "EMPTY", null)];

    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies,
      candidates,
      liveSourceSecrets: [{ secretId: "empty", key: "EMPTY" }]
    });

    // Assert
    expect(result).toEqual({ pins: [{ secretId: "empty", secretVersionId: "empty-v1" }] });
  });

  test("pins a version of a secret the source has since deleted, which the copy still serves", () => {
    // Setup
    const copies = [copy("REMOVED", "kept")];
    const candidates = [candidate("removed", 3, "REMOVED", "kept")];

    // Action
    const result = matchReservedCopiesToSourceVersions({ copies, candidates, liveSourceSecrets: [] });

    // Assert
    expect(result).toEqual({ pins: [{ secretId: "removed", secretVersionId: "removed-v3" }] });
  });

  test("pins a secret that reaches the source through an import sitting in it", () => {
    // Setup
    const copies = [copy("OWN", "own"), copy("CHAINED", "chained", ["copy-in-reserved-folder", "chained-v4"])];
    const candidates = [candidate("own", 1, "OWN", "own"), candidate("chained", 4, "CHAINED", "re-encrypted")];

    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies,
      candidates,
      liveSourceSecrets: [
        { secretId: "own", key: "OWN" },
        { secretId: "chained", key: "CHAINED", position: 1 }
      ]
    });

    // Assert
    expect(result).toEqual({
      pins: [
        { secretId: "own", secretVersionId: "own-v1" },
        { secretId: "chained", secretVersionId: "chained-v4" }
      ]
    });
  });

  test("returns no pins for an empty reserved folder", () => {
    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies: [],
      candidates: [candidate("api-key", 1, "API_KEY", "one")],
      liveSourceSecrets: [{ secretId: "api-key", key: "API_KEY" }]
    });

    // Assert
    expect(result).toEqual({ pins: [] });
  });

  test("refuses the import when one copy matches no source version", () => {
    // Setup
    const copies = [copy("API_KEY", "one"), copy("ORPHAN", "nowhere")];
    const candidates = [candidate("api-key", 1, "API_KEY", "one"), candidate("other", 1, "OTHER", "nowhere")];

    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies,
      candidates,
      liveSourceSecrets: [{ secretId: "api-key", key: "API_KEY" }]
    });

    // Assert
    expect(result).toEqual({ reason: PinTwinSkipReason.NoMatchingVersion, key: "ORPHAN" });
  });

  test("picks the source folder's own secret when it and an imported secret hold the same key and value", () => {
    // Setup
    const copies = [copy("SHARED", "same")];
    const candidates = [candidate("own", 1, "SHARED", "same"), candidate("imported", 1, "SHARED", "same")];

    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies,
      candidates,
      liveSourceSecrets: [
        { secretId: "imported", key: "SHARED", position: 2 },
        { secretId: "own", key: "SHARED" }
      ]
    });

    // Assert
    expect(result).toEqual({ pins: [{ secretId: "own", secretVersionId: "own-v1" }] });
  });

  test("refuses the import when the copy is of a secret the pins would not pick for its key", () => {
    // Setup
    const copies = [copy("SHARED", "from-first-import")];
    const candidates = [
      candidate("first", 1, "SHARED", "from-first-import"),
      candidate("last", 1, "SHARED", "from-last-import")
    ];

    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies,
      candidates,
      liveSourceSecrets: [
        { secretId: "first", key: "SHARED", position: 1 },
        { secretId: "last", key: "SHARED", position: 2 }
      ]
    });

    // Assert
    expect(result).toEqual({ reason: PinTwinSkipReason.SharedKey, key: "SHARED" });
  });

  test("refuses the import when two copies match versions of one secret", () => {
    // Setup
    const copies = [copy("OLD_NAME", "one"), copy("NEW_NAME", "two")];
    const candidates = [candidate("renamed", 1, "OLD_NAME", "one"), candidate("renamed", 2, "NEW_NAME", "two")];

    // Action
    const result = matchReservedCopiesToSourceVersions({
      copies,
      candidates,
      liveSourceSecrets: [{ secretId: "renamed", key: "NEW_NAME" }]
    });

    // Assert
    expect(result).toEqual({ reason: PinTwinSkipReason.AmbiguousMatch, key: "NEW_NAME" });
  });
});
