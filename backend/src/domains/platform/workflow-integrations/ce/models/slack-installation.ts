export const SLACK_CHANNEL_BOT_SCOPES = ["chat:write.public", "chat:write", "channels:read", "groups:read"];

// Approver DMs need these on top of the channel scopes. Requesting a scope the Slack app lacks fails the install.
export const SLACK_DIRECT_MESSAGE_BOT_SCOPES = ["im:write", "users:read", "users:read.email"];

export type TSlackInstallationRecord = {
  teamId: string;
  teamName: string;
  slackUserId: string;
  slackAppId: string;
  slackBotId: string;
  slackBotUserId: string;
  // What the bot was granted at install; empty for an install that predates tracking them.
  botScopes: string[];
  // Encrypted with the org's data key.
  encryptedBotAccessToken: Buffer;
};

// What a Slack workspace install gave us. Replaced whole on reinstall.
export class SlackInstallation {
  private constructor(
    readonly teamId: string,
    readonly teamName: string,
    private readonly slackUserId: string,
    private readonly slackAppId: string,
    private readonly slackBotId: string,
    private readonly slackBotUserId: string,
    private readonly botScopes: string[],
    readonly encryptedBotAccessToken: Buffer
  ) {}

  static restore(record: TSlackInstallationRecord): SlackInstallation {
    return new SlackInstallation(
      record.teamId,
      record.teamName,
      record.slackUserId,
      record.slackAppId,
      record.slackBotId,
      record.slackBotUserId,
      [...record.botScopes],
      record.encryptedBotAccessToken
    );
  }

  // An install from before DMs, or from a Slack app without the DM scopes, has to be reconnected first.
  canSendDirectMessages(): boolean {
    return SLACK_DIRECT_MESSAGE_BOT_SCOPES.every((scope) => this.botScopes.includes(scope));
  }

  toJSON(): TSlackInstallationRecord {
    return {
      teamId: this.teamId,
      teamName: this.teamName,
      slackUserId: this.slackUserId,
      slackAppId: this.slackAppId,
      slackBotId: this.slackBotId,
      slackBotUserId: this.slackBotUserId,
      botScopes: [...this.botScopes],
      encryptedBotAccessToken: this.encryptedBotAccessToken
    };
  }
}
