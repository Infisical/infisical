import { TAlertChannelCipher, TAlertChannelCiphers } from "../services/dependencies";

// "Encrypts" as plain JSON bytes, so a test can read what was stored. `failScopes` makes the key of a scope (its
// project id, or "" for the org's key) unavailable, as KMS failing.
export class FakeAlertChannelCiphers implements TAlertChannelCiphers {
  readonly requested: { orgId: string; projectId?: string | null }[] = [];

  readonly failScopes = new Set<string>();

  static encode(config: unknown): Buffer {
    return Buffer.from(JSON.stringify(config));
  }

  forScope = async (scope: { orgId: string; projectId?: string | null }): Promise<TAlertChannelCipher> => {
    this.requested.push(scope);
    if (this.failScopes.has(scope.projectId ?? "")) throw new Error("kms unavailable");
    return {
      encrypt: (config) => FakeAlertChannelCiphers.encode(config),
      decrypt: (encryptedConfig) => JSON.parse(encryptedConfig.toString()) as Record<string, unknown>
    };
  };
}
