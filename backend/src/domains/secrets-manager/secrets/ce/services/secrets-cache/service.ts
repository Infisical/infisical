import { TSecretsReadCache } from "../dependencies";

// The cached secret reads of every project. Callers check who may clear them.
export type TSecretsCacheService = {
  // Drops every cached read, so the next read of any project goes to the database.
  clearAll(): Promise<void>;
};

export class SecretsCacheService implements TSecretsCacheService {
  constructor(private readonly secretsReadCache: TSecretsReadCache) {}

  clearAll(): Promise<void> {
    return this.secretsReadCache.clear();
  }
}
