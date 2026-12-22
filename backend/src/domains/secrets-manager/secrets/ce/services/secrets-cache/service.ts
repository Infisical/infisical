import { TSecretsReadCache } from "../dependencies";

// Callers check who may clear it.
export type TSecretsCacheService = {
  // Drops every project's cached secret reads.
  clearAll(): Promise<void>;
};

export class SecretsCacheService implements TSecretsCacheService {
  constructor(private readonly secretsReadCache: TSecretsReadCache) {}

  clearAll(): Promise<void> {
    return this.secretsReadCache.clear();
  }
}
