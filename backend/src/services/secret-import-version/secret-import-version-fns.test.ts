import { describe, expect, test, vi } from "vitest";

import { applyImportPinLines, computeImportPinDiff } from "./secret-import-version-fns";
import { ImportPinLineOp } from "./secret-import-version-types";

const TX = { name: "pin-transaction" };

type TPin = { id: string; secretId: string; secretVersionId: string; version: number };
type TImportedPin = Omit<TPin, "id"> & { key?: string; secretImportId?: string; position?: number; createdAt?: Date };

const createDals = ({
  sourceVersions = [],
  importedPins = [],
  currentPins = [],
  goneSecretIds = []
}: {
  sourceVersions?: { id: string; secretId: string; version: number; key?: string }[];
  importedPins?: TImportedPin[];
  currentPins?: TPin[];
  goneSecretIds?: string[];
}) => ({
  secretVersionV2BridgeDAL: {
    findLatestSharedVersionsByFolderId: vi.fn(async () =>
      sourceVersions.map((sourceVersion) => ({ key: sourceVersion.secretId, createdAt: new Date(0), ...sourceVersion }))
    )
  },
  secretImportVersionDAL: {
    findPinsByImportFolderId: vi.fn(async () =>
      importedPins.map((importedPin) => ({
        key: importedPin.secretId,
        secretImportId: "import-upstream",
        position: 1,
        createdAt: new Date(0),
        ...importedPin
      }))
    ),
    findPinsByImportId: vi.fn(async () => currentPins),
    findLiveSecretIds: vi.fn(async (ids: string[]) => new Set(ids.filter((id) => !goneSecretIds.includes(id)))),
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

  test.each([
    { name: "already points at the source's version", pinnedVersion: 2 },
    { name: "is ahead of the source's version", pinnedVersion: 4 }
  ])("lists nothing for a pin that $name", async ({ pinnedVersion }) => {
    // Setup
    const dals = createDals({
      sourceVersions: [{ id: "version-a-2", secretId: "secret-a", version: 2 }],
      currentPins: [
        { id: "pin-a", secretId: "secret-a", secretVersionId: `version-a-${pinnedVersion}`, version: pinnedVersion }
      ]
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

  const DB_URL_IN = {
    first: { key: "DB_URL", secretImportId: "import-first", position: 1 },
    last: { key: "DB_URL", secretImportId: "import-last", position: 2 }
  };
  const importedPin = (secretId: string, version: number, rest: Partial<TImportedPin>) => ({
    secretId,
    secretVersionId: `version-of-${secretId}-${version}`,
    version,
    ...rest
  });

  test.each([
    {
      name: "the source folder's own secret over one its imports bring",
      sourceVersions: [{ id: "version-of-secret-own-1", secretId: "secret-own", version: 1, key: "DB_URL" }],
      importedPins: [importedPin("secret-upstream", 4, DB_URL_IN.last)],
      pinned: { secretId: "secret-own", toSecretVersionId: "version-of-secret-own-1" }
    },
    {
      name: "the secret of the last import when two imports bring different ones",
      importedPins: [
        importedPin("secret-last", 1, DB_URL_IN.last),
        importedPin("secret-first", 7, { ...DB_URL_IN.first, createdAt: new Date(9) })
      ],
      pinned: { secretId: "secret-last", toSecretVersionId: "version-of-secret-last-1" }
    },
    {
      name: "the newest version when two imports bring the same secret",
      importedPins: [importedPin("secret-a", 2, DB_URL_IN.last), importedPin("secret-a", 3, DB_URL_IN.first)],
      pinned: { secretId: "secret-a", toSecretVersionId: "version-of-secret-a-3" }
    },
    {
      name: "the newer secret when one import holds two",
      importedPins: [
        importedPin("secret-old", 1, { key: "DB_URL", createdAt: new Date(1) }),
        importedPin("secret-new", 1, { key: "DB_URL", createdAt: new Date(2) })
      ],
      pinned: { secretId: "secret-new", toSecretVersionId: "version-of-secret-new-1" }
    }
  ])("pins one secret per key: $name", async ({ sourceVersions, importedPins, pinned }) => {
    // Setup
    const dals = createDals({ sourceVersions, importedPins });

    // Action
    const lines = await diff(dals, "folder-source");

    // Assert
    expect(lines).toEqual([{ op: ImportPinLineOp.Add, fromSecretVersionId: null, ...pinned }]);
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

  test("reports the lines of a secret deleted at the source as not applied, except its delete, and applies the others", async () => {
    // Setup
    const dals = createDals({
      currentPins: [
        { id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 },
        { id: "pin-gone", secretId: "secret-gone", secretVersionId: "version-gone-5", version: 5 },
        { id: "pin-deleted", secretId: "secret-deleted", secretVersionId: "version-deleted-1", version: 1 }
      ],
      goneSecretIds: ["secret-gone", "secret-gone-new", "secret-deleted"]
    });
    const goneUpdate = {
      id: "line-1",
      op: ImportPinLineOp.Update,
      secretId: "secret-gone",
      fromSecretVersionId: "version-gone-5",
      toSecretVersionId: "version-gone-6",
      toVersion: 6
    };
    const goneAdd = {
      id: "line-2",
      op: ImportPinLineOp.Add,
      secretId: "secret-gone-new",
      fromSecretVersionId: null,
      toSecretVersionId: "version-gone-new-1",
      toVersion: 1
    };

    // Action
    const result = await apply(dals, [
      goneUpdate,
      goneAdd,
      {
        id: "line-3",
        op: ImportPinLineOp.Update,
        secretId: "secret-a",
        fromSecretVersionId: "version-a-2",
        toSecretVersionId: "version-a-3",
        toVersion: 3
      },
      {
        id: "line-4",
        op: ImportPinLineOp.Delete,
        secretId: "secret-deleted",
        fromSecretVersionId: "version-deleted-1",
        toSecretVersionId: null,
        toVersion: null
      }
    ]);

    // Assert
    expect(dals.secretImportVersionDAL.findLiveSecretIds).toHaveBeenCalledExactlyOnceWith(
      ["secret-gone", "secret-gone-new", "secret-a"],
      TX
    );
    expect(dals.secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledWith(
      [{ secretImportId: "import-1", secretVersionId: "version-a-3", secretId: "secret-a" }],
      TX
    );
    expect(dals.secretImportVersionDAL.delete).toHaveBeenCalledWith({ $in: { id: ["pin-deleted"] } }, TX);
    expect(result).toEqual({ upsertedCount: 1, deletedCount: 1, unappliedLines: [goneUpdate, goneAdd] });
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
