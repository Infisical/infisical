import { TSlackBlock, TSlackPayload } from "@app/lib/slack/slack-webhook";

// Slack sends these back on every click, and DMs already sent carry them, so they never change.
export const SLACK_DECISION_BLOCK_ID = "approval_decision";

export enum SlackApprovalAction {
  Approve = "approval_approve",
  Deny = "approval_deny"
}

const decisionBlock = (messageId: string): TSlackBlock => ({
  type: "actions",
  block_id: SLACK_DECISION_BLOCK_ID,
  elements: [
    {
      type: "button",
      text: { type: "plain_text", text: "Approve", emoji: true },
      action_id: SlackApprovalAction.Approve,
      value: messageId,
      style: "primary"
    },
    {
      type: "button",
      text: { type: "plain_text", text: "Deny", emoji: true },
      action_id: SlackApprovalAction.Deny,
      value: messageId,
      style: "danger"
    }
  ]
});

export const withDecisionButtons = (message: TSlackPayload, messageId: string): TSlackPayload => {
  const attachments = message.attachments ?? [];
  if (attachments.length === 0) return { ...message, blocks: [...message.blocks, decisionBlock(messageId)] };
  const last = attachments[attachments.length - 1];
  const linkIndex = last.blocks.findIndex((block) => block.type === "actions");
  const blocks = [...last.blocks];
  blocks.splice(linkIndex === -1 ? blocks.length : linkIndex, 0, decisionBlock(messageId));
  return { ...message, attachments: [...attachments.slice(0, -1), { ...last, blocks }] };
};

export const withoutDecisionButtons = (message: TSlackPayload): TSlackPayload => {
  const isDecision = (block: TSlackBlock) => block.type === "actions" && block.block_id === SLACK_DECISION_BLOCK_ID;
  return {
    ...message,
    blocks: message.blocks.filter((block) => !isDecision(block)),
    attachments: message.attachments?.map((attachment) => ({
      ...attachment,
      blocks: attachment.blocks.filter((block) => !isDecision(block))
    }))
  };
};
