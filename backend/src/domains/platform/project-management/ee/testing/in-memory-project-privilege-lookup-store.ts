import { TProjectPrivilegeLookupStore } from "../services/dependencies";

type TUserRow = {
  username: string;
  email: string | null;
  superAdmin: boolean;
  firstName?: string | null;
  lastName?: string | null;
};

export class InMemoryProjectPrivilegeLookupStore implements TProjectPrivilegeLookupStore {
  private readonly users = new Map<string, TUserRow>();

  private readonly identities = new Map<string, { name: string }>();

  addUser(id: string, user: TUserRow): void {
    this.users.set(id, user);
  }

  addIdentity(id: string, identity: { name: string }): void {
    this.identities.set(id, identity);
  }

  async findUser(userId: string) {
    const user = this.users.get(userId);
    return user ? { ...user, firstName: user.firstName ?? null, lastName: user.lastName ?? null } : null;
  }

  async findIdentity(identityId: string) {
    return this.identities.get(identityId) ?? null;
  }
}
