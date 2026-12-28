import { TBreachedPasswordClient } from "../services/dependencies";

export class FakeBreachedPasswordClient implements TBreachedPasswordClient {
  readonly breached = new Set<string>();

  readonly checked: string[] = [];

  async isBreached(password: string): Promise<boolean> {
    this.checked.push(password);
    return this.breached.has(password);
  }
}
