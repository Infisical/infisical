import { TUniversalAuthRecord, UniversalAuth } from "../models/universal-auth";
import { TUniversalAuthStore } from "../services/dependencies";
import { InMemoryAuthMethodStore } from "./in-memory-auth-method-store";

export class InMemoryUniversalAuthStore
  extends InMemoryAuthMethodStore<UniversalAuth, TUniversalAuthRecord>
  implements TUniversalAuthStore
{
  constructor() {
    super((record: TUniversalAuthRecord) => UniversalAuth.restore(record));
  }

  async findByClientId(clientId: string): Promise<UniversalAuth | null> {
    const row = [...this.rows.values()].find((candidate) => candidate.clientId === clientId);
    return row ? UniversalAuth.restore(structuredClone(row)) : null;
  }
}
