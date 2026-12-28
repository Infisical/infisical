export const SLACK_CHANNEL_BOT_SCOPES = ["chat:write.public", "chat:write", "channels:read", "groups:read"];

// Approver DMs need these on top of the channel scopes. Requesting a scope the Slack app lacks fails the install.
export const SLACK_DIRECT_MESSAGE_BOT_SCOPES = ["im:write", "users:read", "users:read.email"];

// The /infisical slash command. Requested only once the instance admin says the Slack app defines it.
export const SLACK_COMMAND_BOT_SCOPES = ["commands"];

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
  // At most one install per workspace answers /infisical, across orgs.
  slashCommandsEnabled: boolean;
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
    readonly encryptedBotAccessToken: Buffer,
    readonly slashCommandsEnabled: boolean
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
      record.encryptedBotAccessToken,
      record.slashCommandsEnabled
    );
  }

  get appId(): string {
    return this.slackAppId;
  }

  canReceiveCommands(): boolean {
    return SLACK_COMMAND_BOT_SCOPES.every((scope) => this.botScopes.includes(scope)) && this.canSendDirectMessages();
  }

  withSlashCommands(enabled: boolean): SlackInstallation {
    return SlackInstallation.restore({ ...this.toJSON(), slashCommandsEnabled: enabled });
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
      encryptedBotAccessToken: this.encryptedBotAccessToken,
      slashCommandsEnabled: this.slashCommandsEnabled
    };
  }
}
