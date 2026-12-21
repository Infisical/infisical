import { EncryptedCredentials, TDecrypt, TEncrypt } from "./encrypted-credentials";
import { SlackAppCredentials } from "./slack-app-credentials";

// Field names match the super_admin columns, so restore() takes the row as it is.
export type TEncryptedSlackCredentialsRecord = {
  encryptedSlackClientId?: Buffer | null;
  encryptedSlackClientSecret?: Buffer | null;
  encryptedSlackSigningSecret?: Buffer | null;
};

export class EncryptedSlackCredentials extends EncryptedCredentials {
  protected readonly clearable = false;

  private constructor(
    private readonly clientId: Buffer | null,
    private readonly clientSecret: Buffer | null,
    private readonly signingSecret: Buffer | null
  ) {
    super();
  }

  static restore(record: TEncryptedSlackCredentialsRecord): EncryptedSlackCredentials {
    return new EncryptedSlackCredentials(
      record.encryptedSlackClientId ?? null,
      record.encryptedSlackClientSecret ?? null,
      record.encryptedSlackSigningSecret ?? null
    );
  }

  // Values left undefined stay as they are.
  change(
    input: { clientId?: string; clientSecret?: string; signingSecret?: string },
    encrypt: TEncrypt
  ): EncryptedSlackCredentials {
    return new EncryptedSlackCredentials(
      this.encryptIfGiven("Slack client ID", input.clientId, this.clientId, encrypt),
      this.encryptIfGiven("Slack client secret", input.clientSecret, this.clientSecret, encrypt),
      this.encryptIfGiven("Slack signing secret", input.signingSecret, this.signingSecret, encrypt)
    );
  }

  async decrypt(decrypt: TDecrypt): Promise<SlackAppCredentials> {
    return SlackAppCredentials.restore({
      clientId: await EncryptedCredentials.decryptText(this.clientId, decrypt),
      clientSecret: await EncryptedCredentials.decryptText(this.clientSecret, decrypt),
      signingSecret: await EncryptedCredentials.decryptText(this.signingSecret, decrypt)
    });
  }

  toJSON(): Required<TEncryptedSlackCredentialsRecord> {
    return {
      encryptedSlackClientId: this.clientId,
      encryptedSlackClientSecret: this.clientSecret,
      encryptedSlackSigningSecret: this.signingSecret
    };
  }
}
