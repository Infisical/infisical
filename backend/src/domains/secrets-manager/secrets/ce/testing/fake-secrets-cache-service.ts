import { TSecretsCacheService } from "../services/secrets-cache/service";

// Counts clears. Set `failure` to make them throw.
export class FakeSecretsCacheService implements TSecretsCacheService {
  clears = 0;

  failure: Error | null = null;

  clearAll: TSecretsCacheService["clearAll"] = async () => {
    if (this.failure) throw this.failure;
    this.clears += 1;
  };
}
