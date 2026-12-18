export type TSlackAppCredentialsRecord = { clientId: string; clientSecret: string; signingSecret: string };

// The instance's Slack app, decrypted. A value that is not set is "".
export class SlackAppCredentials {
  private constructor(
    readonly clientId: string,
    readonly clientSecret: string,
    readonly signingSecret: string
  ) {}

  static restore(record: TSlackAppCredentialsRecord): SlackAppCredentials {
    return new SlackAppCredentials(record.clientId, record.clientSecret, record.signingSecret);
  }

  // Each value the instance has not stored falls back to the env's (WORKFLOW_SLACK_CLIENT_ID, _SECRET and _SIGNING_SECRET).
  orEnv(defaults: { clientId?: string; clientSecret?: string; signingSecret?: string }): SlackAppCredentials {
    return new SlackAppCredentials(
      this.clientId || defaults.clientId || "",
      this.clientSecret || defaults.clientSecret || "",
      this.signingSecret || defaults.signingSecret || ""
    );
  }

  toJSON(): TSlackAppCredentialsRecord {
    return { clientId: this.clientId, clientSecret: this.clientSecret, signingSecret: this.signingSecret };
  }
}
