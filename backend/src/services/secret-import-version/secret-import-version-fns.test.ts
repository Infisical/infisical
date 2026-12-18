import { describe, expect, test, vi } from "vitest";

import { applyImportPinLines, computeImportPinDiff } from "./secret-import-version-fns";
import { ImportPinLineOp } from "./secret-import-version-types";

const TX = { name: "pin-transaction" };

type TPin = { id: string; secretId: string; secretVersionId: string; version: number };

const createDals = ({
  sourceVersions = [],
  importedPins = [],
  currentPins = []
}: {
  sourceVersions?: { id: string; secretId: string; version: number }[];
  importedPins?: { secretId: string; secretVersionId: string; version: number }[];
  currentPins?: TPin[];
}) => ({
  secretVersionV2BridgeDAL: { findLatestSharedVersionsByFolderId: vi.fn(async () => sourceVersions) },
  secretImportVersionDAL: {
    findPinsByImportFolderId: vi.fn(async () => importedPins),
    findPinsByImportId: vi.fn(async () => currentPins),
    upsertNewerPins: vi.fn(async (pins: unknown[]) => pins.length),
    delete: vi.fn(async () => [])
  }
});

const diff = (dals: ReturnType<typeof createDals>, sourceFolderId?: string) =>
  computeImportPinDiff({ ...dals, secretImportId: "import-1", sourceFolderId } as never, TX as never);

describe("the difference between an import's pins and its source", () => {
  test("lists a create for a new source secret, an update for a newer version and a delete for a secret that left", async () => {
    // Setup
    const dals = createDals({
      sourceVersions: [
        { id: "version-a-3", secretId: "secret-a", version: 3 },
        { id: "version-new-1", secretId: "secret-new", version: 1 }
      ],
      currentPins: [
        { id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 },
        { id: "pin-gone", secretId: "secret-gone", secretVersionId: "version-gone-5", version: 5 }
      ]
    });

    // Action
    const lines = await diff(dals, "folder-source");

    // Assert
    expect(lines).toEqual([
      {
        op: ImportPinLineOp.Update,
        secretId: "secret-a",
        fromSecretVersionId: "version-a-2",
        toSecretVersionId: "version-a-3"
      },
      {
        op: ImportPinLineOp.Add,
        secretId: "secret-new",
        fromSecretVersionId: null,
        toSecretVersionId: "version-new-1"
      },
      {
        op: ImportPinLineOp.Delete,
        secretId: "secret-gone",
        fromSecretVersionId: "version-gone-5",
        toSecretVersionId: null
      }
    ]);
    expect(dals.secretImportVersionDAL.findPinsByImportId).toHaveBeenCalledWith("import-1", TX);
  });

  test("lists nothing when every pin already points at the source's version", async () => {
    // Setup
    const dals = createDals({
      sourceVersions: [{ id: "version-a-2", secretId: "secret-a", version: 2 }],
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 }]
    });

    // Action
    const lines = await diff(dals, "folder-source");

    // Assert
    expect(lines).toEqual([]);
  });

  test("never proposes moving a pin back to an older version", async () => {
    // Setup
    const dals = createDals({
      sourceVersions: [{ id: "version-a-2", secretId: "secret-a", version: 2 }],
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-4", version: 4 }]
    });

    // Action
    const lines = await diff(dals, "folder-source");

    // Assert
    expect(lines).toEqual([]);
  });

  test("includes what the imports sitting in the source folder pin", async () => {
    // Setup
    const dals = createDals({
      importedPins: [{ secretId: "secret-upstream", secretVersionId: "version-upstream-4", version: 4 }]
    });

    // Action
    const lines = await diff(dals, "folder-source");

    // Assert
    expect(lines).toEqual([
      {
        op: ImportPinLineOp.Add,
        secretId: "secret-upstream",
        fromSecretVersionId: null,
        toSecretVersionId: "version-upstream-4"
      }
    ]);
  });

  test("turns every pin into a delete, without reading a source, when the source folder is gone", async () => {
    // Setup
    const dals = createDals({
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 }]
    });

    // Action
    const lines = await diff(dals);

    // Assert
    expect(lines).toEqual([
      { op: ImportPinLineOp.Delete, secretId: "secret-a", fromSecretVersionId: "version-a-2", toSecretVersionId: null }
    ]);
    expect(dals.secretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId).not.toHaveBeenCalled();
  });
});

describe("applying the lines of a merged change request to an import's pins", () => {
  const apply = (dals: ReturnType<typeof createDals>, lines: Parameters<typeof applyImportPinLines>[0]["lines"]) =>
    applyImportPinLines({ ...dals, secretImportId: "import-1", lines } as never, TX as never);

  test("pins the approved versions and removes the approved deletions", async () => {
    // Setup
    const dals = createDals({
      currentPins: [
        { id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 },
        { id: "pin-gone", secretId: "secret-gone", secretVersionId: "version-gone-5", version: 5 }
      ]
    });

    // Action
    const result = await apply(dals, [
      {
        id: "line-1",
        op: ImportPinLineOp.Update,
        secretId: "secret-a",
        fromSecretVersionId: "version-a-2",
        toSecretVersionId: "version-a-3",
        toVersion: 3
      },
      {
        id: "line-2",
        op: ImportPinLineOp.Add,
        secretId: "secret-new",
        fromSecretVersionId: null,
        toSecretVersionId: "version-new-1",
        toVersion: 1
      },
      {
        id: "line-3",
        op: ImportPinLineOp.Delete,
        secretId: "secret-gone",
        fromSecretVersionId: "version-gone-5",
        toSecretVersionId: null,
        toVersion: null
      }
    ]);

    // Assert
    expect(dals.secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledWith(
      [
        { secretImportId: "import-1", secretVersionId: "version-a-3", secretId: "secret-a" },
        { secretImportId: "import-1", secretVersionId: "version-new-1", secretId: "secret-new" }
      ],
      TX
    );
    expect(dals.secretImportVersionDAL.delete).toHaveBeenCalledWith({ $in: { id: ["pin-gone"] } }, TX);
    expect(result).toEqual({ upsertedCount: 2, deletedCount: 1, unappliedLines: [] });
  });

  test("leaves a pin that has since moved past the approved version and reports the line as not applied", async () => {
    // Setup
    const dals = createDals({
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-5", version: 5 }]
    });
    const staleUpdate = {
      id: "line-1",
      op: ImportPinLineOp.Update,
      secretId: "secret-a",
      fromSecretVersionId: "version-a-2",
      toSecretVersionId: "version-a-3",
      toVersion: 3
    };
    const staleDelete = {
      id: "line-2",
      op: ImportPinLineOp.Delete,
      secretId: "secret-a",
      fromSecretVersionId: "version-a-2",
      toSecretVersionId: null,
      toVersion: null
    };

    // Action
    const result = await apply(dals, [staleUpdate, staleDelete]);

    // Assert
    expect(dals.secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledWith([], TX);
    expect(dals.secretImportVersionDAL.delete).not.toHaveBeenCalled();
    expect(result.unappliedLines).toEqual([staleUpdate, staleDelete]);
  });

  test("treats a line the pins already reflect as applied", async () => {
    // Setup
    const dals = createDals({
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-3", version: 3 }]
    });

    // Action
    const result = await apply(dals, [
      {
        id: "line-1",
        op: ImportPinLineOp.Update,
        secretId: "secret-a",
        fromSecretVersionId: "version-a-2",
        toSecretVersionId: "version-a-3",
        toVersion: 3
      },
      {
        id: "line-2",
        op: ImportPinLineOp.Delete,
        secretId: "secret-already-removed",
        fromSecretVersionId: "version-x-1",
        toSecretVersionId: null,
        toVersion: null
      }
    ]);

    // Assert
    expect(result).toEqual({ upsertedCount: 0, deletedCount: 0, unappliedLines: [] });
  });
});
