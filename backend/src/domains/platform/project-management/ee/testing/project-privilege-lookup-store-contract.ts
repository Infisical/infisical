import { TProjectPrivilegeLookupStore } from "../services/dependencies";

export type TProjectPrivilegeLookupFixture = {
  store: TProjectPrivilegeLookupStore;
  newOrg: () => Promise<string>;
  addUser: (input: {
    username: string;
    email: string;
    superAdmin: boolean;
    firstName: string;
    lastName: string;
  }) => Promise<string>;
  addIdentity: (input: { orgId: string; name: string }) => Promise<string>;
};

// What every TProjectPrivilegeLookupStore must do, run in memory and on Postgres.
export const projectPrivilegeLookupStoreContract = (
  name: string,
  makeFixture: () => Promise<TProjectPrivilegeLookupFixture>
) => {
  describe(`${name} (project privilege lookup store contract)`, () => {
    test("should find a user's profile and an identity's name, and nothing for an unknown id", async () => {
      // Setup
      const { store, newOrg, addUser, addIdentity } = await makeFixture();
      const orgId = await newOrg();
      const username = `ada-${Math.random().toString(36).slice(2, 10)}@example.com`;
      const userId = await addUser({
        username,
        email: username,
        superAdmin: true,
        firstName: "Ada",
        lastName: "Lovelace"
      });
      const identityId = await addIdentity({ orgId, name: "deployer" });

      // Action
      const user = await store.findUser(userId);
      const identity = await store.findIdentity(identityId);
      const unknown = await store.findUser("00000000-0000-0000-0000-000000000000");

      // Assert
      expect(user).toEqual({ username, email: username, superAdmin: true, firstName: "Ada", lastName: "Lovelace" });
      expect(identity).toEqual({ name: "deployer" });
      expect(unknown).toBeNull();
    });
  });
};
