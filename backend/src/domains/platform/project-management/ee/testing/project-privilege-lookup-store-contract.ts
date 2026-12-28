import { TProjectPrivilegeLookupStore } from "../services/dependencies";

export type TProjectPrivilegeLookupFixture = {
  store: TProjectPrivilegeLookupStore;
  addUser: (input: {
    username: string;
    email: string;
    superAdmin: boolean;
    firstName: string;
    lastName: string;
  }) => Promise<string>;
};

export const projectPrivilegeLookupStoreContract = (
  name: string,
  makeFixture: () => Promise<TProjectPrivilegeLookupFixture>
) => {
  describe(`${name} (project privilege lookup store contract)`, () => {
    test("should find a user's profile, and nothing for an unknown id", async () => {
      // Setup
      const { store, addUser } = await makeFixture();
      const username = `ada-${Math.random().toString(36).slice(2, 10)}@example.com`;
      const userId = await addUser({
        username,
        email: username,
        superAdmin: true,
        firstName: "Ada",
        lastName: "Lovelace"
      });

      // Action
      const user = await store.findUser(userId);
      const unknown = await store.findUser("00000000-0000-0000-0000-000000000000");

      // Assert
      expect(user).toEqual({ username, email: username, superAdmin: true, firstName: "Ada", lastName: "Lovelace" });
      expect(unknown).toBeNull();
    });
  });
};
