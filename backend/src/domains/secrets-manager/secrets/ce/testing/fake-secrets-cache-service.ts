import { TSecretsCacheService } from "../services/secrets-cache/service";

// Counts the clears a caller asks for, and fails them when a test sets `failure`.
export class FakeSecretsCacheService implements TSecretsCacheService {
  clears = 0;

  failure: Error | null = null;

  clearAll: TSecretsCacheService["clearAll"] = async () => {
    if (this.failure) throw this.failure;
    this.clears += 1;
  };
}
