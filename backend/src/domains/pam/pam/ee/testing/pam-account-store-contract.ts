import { TPamAccountStore } from "../services/dependencies";

type TPamAccountStoreFixture = {
  store: TPamAccountStore;
  // A folder in a fresh project.
  newFolderId: () => Promise<string>;
  // An account in the folder, or in no folder for null.
  addAccount: (folderId: string | null) => Promise<string>;
};

export const describePamAccountStoreContract = (name: string, setup: () => Promise<TPamAccountStoreFixture>) => {
  describe(`${name}: listIdsInFolders`, () => {
    test("should return the accounts in the folders and no others", async () => {
      // Setup
      const { store, newFolderId, addAccount } = await setup();
      const [first, second, other] = [await newFolderId(), await newFolderId(), await newFolderId()];
      const inFirst = await addAccount(first);
      const inSecond = await addAccount(second);
      await addAccount(other);
      await addAccount(null);

      // Action
      const ids = await store.listIdsInFolders([first, second]);

      // Assert
      expect(ids.sort()).toEqual([inFirst, inSecond].sort());
    });

    test("should return nothing for no folders", async () => {
      // Setup
      const { store, addAccount } = await setup();
      await addAccount(null);

      // Action
      const ids = await store.listIdsInFolders([]);

      // Assert
      expect(ids).toEqual([]);
    });
  });
};
