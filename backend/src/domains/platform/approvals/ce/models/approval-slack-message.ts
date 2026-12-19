export type TApprovalSlackMessageRecord = {
  id: string;
  orgId: string;
  approvalRequestId: string;
  // The approver the DM was sent to, who is who a click on it acts as.
  userId: string;
  workflowIntegrationId: string;
  slackUserId: string;
  slackChannelId: string;
  messageTs: string;
  // The posted message, encrypted with the org's data key, so the close rewrite can restate it.
  encryptedMessage: Buffer;
  createdAt: Date;
};

// A Slack DM sent to one approver about a pending request, kept so its decision buttons can be matched to the approver
// and the message rewritten when the request closes. Stored in approval_request_slack_messages.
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

  // The id is chosen before the DM is posted, because its decision buttons carry it.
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
