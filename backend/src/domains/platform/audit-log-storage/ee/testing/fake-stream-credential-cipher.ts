import type { TLogStreamCredentials, TStreamCredentialCipher } from "../services/dependencies";

// Stores credentials as plain JSON. Set failWith to make decrypt throw, as when the org's KMS key is unavailable.
export class FakeStreamCredentialCipher implements TStreamCredentialCipher {
  failWith: Error | null = null;

  decrypts = 0;

  // eslint-disable-next-line class-methods-use-this
  encrypt = async (_orgId: string, credentials: TLogStreamCredentials) => Buffer.from(JSON.stringify(credentials));

  decrypt = async (_orgId: string, encryptedCredentials: Buffer) => {
    this.decrypts += 1;
    if (this.failWith) throw this.failWith;
    return JSON.parse(encryptedCredentials.toString()) as TLogStreamCredentials;
  };
}
