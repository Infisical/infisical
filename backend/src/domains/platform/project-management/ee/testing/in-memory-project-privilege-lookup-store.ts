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

  addUser(id: string, user: TUserRow): void {
    this.users.set(id, user);
  }

  async findUser(userId: string) {
    const user = this.users.get(userId);
    return user ? { ...user, firstName: user.firstName ?? null, lastName: user.lastName ?? null } : null;
  }
}
