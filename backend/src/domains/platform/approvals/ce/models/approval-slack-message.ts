export type TApprovalSlackMessageRecord = {
  id: string;
  orgId: string;
  approvalRequestId: string;
  // Clicks on the DM act as this user.
  userId: string;
  workflowIntegrationId: string;
  slackUserId: string;
  slackChannelId: string;
  messageTs: string;
  // Encrypted with the org's data key. Kept so the rewrite on close can restate it.
  encryptedMessage: Buffer;
  createdAt: Date;
};

export class ApprovalSlackMessage {
  private constructor(
    readonly id: string,
    readonly orgId: string,
    readonly approvalRequestId: string,
    readonly userId: string,
    readonly workflowIntegrationId: string,
    readonly slackUserId: string,
    readonly slackChannelId: string,
    readonly messageTs: string,
    private readonly message: Buffer,
    readonly createdAt: Date
  ) {}

  // The caller picks the id before posting the DM, since its buttons carry it.
  static create(input: Omit<TApprovalSlackMessageRecord, "createdAt">): ApprovalSlackMessage {
    return ApprovalSlackMessage.restore({ ...input, createdAt: new Date() });
  }

  static restore(record: TApprovalSlackMessageRecord): ApprovalSlackMessage {
    return new ApprovalSlackMessage(
      record.id,
      record.orgId,
      record.approvalRequestId,
      record.userId,
      record.workflowIntegrationId,
      record.slackUserId,
      record.slackChannelId,
      record.messageTs,
      Buffer.from(record.encryptedMessage),
      record.createdAt
    );
  }

  get encryptedMessage(): Buffer {
    return Buffer.from(this.message);
  }

  isSentTo(slackUserId: string): boolean {
    return this.slackUserId === slackUserId;
  }

  toJSON(): TApprovalSlackMessageRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      approvalRequestId: this.approvalRequestId,
      userId: this.userId,
      workflowIntegrationId: this.workflowIntegrationId,
      slackUserId: this.slackUserId,
      slackChannelId: this.slackChannelId,
      messageTs: this.messageTs,
      encryptedMessage: this.encryptedMessage,
      createdAt: this.createdAt
    };
  }
}
