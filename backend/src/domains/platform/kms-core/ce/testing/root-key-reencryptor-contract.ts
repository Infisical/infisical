import { randomBytes } from "node:crypto";

import { TRootKeyReencryptor, TRootKeyValueRow } from "../services/dependencies";

export type TRootKeyReencryptorFixture = {
  reencryptor: TRootKeyReencryptor;
  // The column the fixture's rows keep their root key value in.
  column: string;
  insertRow: (value: Buffer) => Promise<string>;
  read: (id: string) => Promise<Buffer | null>;
  overwrite: (id: string, value: Buffer) => Promise<void>;
  remove: (id: string) => Promise<void>;
};

const value = () => randomBytes(40);

// The table may hold rows other tests wrote, so every check is about the rows this test inserted.
const walk = async (reencryptor: TRootKeyReencryptor, limit: number) => {
  const rows: TRootKeyValueRow[] = [];
  let cursor: string | null = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- each page starts after the one before
    const page: TRootKeyValueRow[] = await reencryptor.findAfter(cursor, limit);
    rows.push(...page);
    if (page.length < limit) return rows;
    cursor = page[page.length - 1].cursor;
  }
};

export const describeRootKeyReencryptorContract = (name: string, setup: () => Promise<TRootKeyReencryptorFixture>) => {
  describe(`TRootKeyReencryptor contract (${name})`, () => {
    test("should return every row once, in a fixed order, page by page", async () => {
      // Setup
      const { reencryptor, insertRow } = await setup();
      const inserted: string[] = [];
      for (let index = 0; index < 5; index += 1) {
        // eslint-disable-next-line no-await-in-loop
        inserted.push(await insertRow(value()));
      }

      // Action
      const cursors = (await walk(reencryptor, 2)).map((row) => row.cursor);

      // Assert
      expect(cursors).toEqual([...new Set(cursors)].sort());
      expect(cursors).toEqual(expect.arrayContaining(inserted));
    });

    test("should start after the cursor it is given", async () => {
      // Setup
      const { reencryptor, insertRow } = await setup();
      const ids = (await Promise.all([insertRow(value()), insertRow(value()), insertRow(value())])).sort();

      // Action
      const after = await reencryptor.findAfter(ids[0], 1000);

      // Assert
      expect(after.every((row) => row.cursor > ids[0])).toBe(true);
      expect(after.map((row) => row.id)).toEqual(expect.arrayContaining(ids.slice(1)));
    });

    test("should return the stored value under its column", async () => {
      // Setup
      const { reencryptor, insertRow, column } = await setup();
      const stored = value();
      const id = await insertRow(stored);

      // Action
      const row = (await walk(reencryptor, 50)).find((candidate) => candidate.id === id);

      // Assert
      expect(row?.values[column]).toEqual(stored);
      // An empty column is left out, never passed on as null: the job reads every value it gets.
      expect(Object.values(row?.values ?? {}).every((entry) => Buffer.isBuffer(entry))).toBe(true);
    });

    test("should save the new value while the row still holds the one read", async () => {
      // Setup
      const { reencryptor, insertRow, read, column } = await setup();
      const current = value();
      const next = value();
      const id = await insertRow(current);

      // Action
      const saved = await reencryptor.saveIfUnchanged(id, { [column]: current }, { [column]: next });

      // Assert
      expect(saved).toBe(true);
      expect(await read(id)).toEqual(next);
    });

    test("should keep a value a request wrote after the row was read", async () => {
      // Setup
      const { reencryptor, insertRow, read, overwrite, column } = await setup();
      const current = value();
      const written = value();
      const id = await insertRow(current);
      await overwrite(id, written);

      // Action
      const saved = await reencryptor.saveIfUnchanged(id, { [column]: current }, { [column]: value() });

      // Assert
      expect(saved).toBe(false);
      expect(await read(id)).toEqual(written);
    });

    test("should save nothing for a row that is gone", async () => {
      // Setup
      const { reencryptor, insertRow, remove, column } = await setup();
      const current = value();
      const id = await insertRow(current);
      await remove(id);

      // Action
      const saved = await reencryptor.saveIfUnchanged(id, { [column]: current }, { [column]: value() });

      // Assert
      expect(saved).toBe(false);
    });

    test("should refuse columns that differ before and after, or that it does not own", async () => {
      // Setup
      const { reencryptor, insertRow, read, column } = await setup();
      const current = value();
      const id = await insertRow(current);

      // Action and Assert
      await expect(reencryptor.saveIfUnchanged(id, { [column]: current }, {})).rejects.toThrow(
        "needs the same known columns"
      );
      await expect(reencryptor.saveIfUnchanged(id, { other: current }, { other: value() })).rejects.toThrow(
        "needs the same known columns"
      );
      expect(await read(id)).toEqual(current);
    });

    test("should count the rows it walks", async () => {
      // Setup
      const { reencryptor, insertRow } = await setup();
      const before = await reencryptor.count();
      await insertRow(value());
      await insertRow(value());

      // Action
      const after = await reencryptor.count();

      // Assert
      expect(after - before).toBe(2);
    });
  });
};
