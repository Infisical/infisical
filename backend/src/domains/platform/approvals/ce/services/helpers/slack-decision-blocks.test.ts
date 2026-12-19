import { TSlackBlock, TSlackPayload } from "@app/lib/slack/slack-webhook";

import {
  SLACK_DECISION_BLOCK_ID,
  SlackApprovalAction,
  withDecisionButtons,
  withoutDecisionButtons
} from "./slack-decision-blocks";

describe("withDecisionButtons", () => {
  // DMs already posted carry these ids, so renaming one strands their buttons.
  it("should keep the block and action ids that posted DMs carry", () => {
    expect(SLACK_DECISION_BLOCK_ID).toBe("approval_decision");
    expect(SlackApprovalAction.Approve).toBe("approval_approve");
    expect(SlackApprovalAction.Deny).toBe("approval_deny");
  });

  it("should add Approve and Deny buttons carrying the DM id after the blocks of a message with no attachments", () => {
    // Setup
    const header = { type: "header", text: { type: "plain_text", text: "PAM Access Request" } } as TSlackBlock;

    // Action
    const withButtons = withDecisionButtons({ text: "request", blocks: [header] }, "message-1");

    // Assert
    expect(withButtons.blocks).toEqual([
      header,
      {
        type: "actions",
        block_id: "approval_decision",
        elements: [
          expect.objectContaining({ action_id: "approval_approve", value: "message-1", style: "primary" }),
          expect.objectContaining({ action_id: "approval_deny", value: "message-1", style: "danger" })
        ]
      }
    ]);
  });

  it("should put the decision buttons before the View in Infisical link", () => {
    // Setup
    const link = {
      type: "actions",
      elements: [{ type: "button", text: { type: "plain_text", text: "View in Infisical" }, url: "https://x" }]
    } as TSlackBlock;
    const message: TSlackPayload = { text: "request", blocks: [], attachments: [{ color: "#1f6feb", blocks: [link] }] };

    // Action
    const withButtons = withDecisionButtons(message, "message-1");

    // Assert
    const [decision, viewLink] = withButtons.attachments?.[0].blocks ?? [];
    expect(JSON.stringify(decision)).toContain(`"block_id":"${SLACK_DECISION_BLOCK_ID}"`);
    expect(viewLink).toEqual(link);
  });
});

describe("withoutDecisionButtons", () => {
  it("should remove the decision buttons and keep the View in Infisical link", () => {
    // Setup
    const message: TSlackPayload = {
      text: "request",
      blocks: [{ type: "header", text: { type: "plain_text", text: "PAM Access Request" } }],
      attachments: [
        {
          color: "#1f6feb",
          blocks: [
            {
              type: "actions",
              block_id: SLACK_DECISION_BLOCK_ID,
              elements: [{ type: "button", text: { type: "plain_text", text: "Approve" }, value: "id" }]
            },
            {
              type: "actions",
              elements: [{ type: "button", text: { type: "plain_text", text: "View in Infisical" }, url: "https://x" }]
            }
          ]
        }
      ]
    };

    // Action
    const stripped = withoutDecisionButtons(message);

    // Assert
    expect(stripped.attachments?.[0].blocks).toEqual([message.attachments![0].blocks[1]]);
  });
});
