import { TSlackBlock, TSlackPayload } from "@app/lib/slack/slack-webhook";

import { SLACK_DECISION_BLOCK_ID, withDecisionButtons, withoutDecisionButtons } from "./slack-decision-blocks";

describe("withDecisionButtons", () => {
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
