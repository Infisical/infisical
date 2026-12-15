export const SLACK_WEBHOOK_TIMEOUT = 7 * 1000;

export type TSlackBlock =
  | { type: "header"; text: { type: "plain_text"; text: string; emoji?: boolean } }
  | { type: "section"; text: { type: "mrkdwn"; text: string } }
  | { type: "section"; text: { type: "plain_text"; text: string; emoji?: boolean } }
  | { type: "section"; fields: Array<{ type: "mrkdwn"; text: string }> }
  | { type: "context"; elements: Array<{ type: "mrkdwn" | "plain_text"; text: string }> }
  | { type: "divider" }
  | {
      type: "rich_text";
      elements: Array<{
        type: "rich_text_section" | "rich_text_quote";
        elements: Array<{ type: "text"; text: string; style?: { bold?: boolean } }>;
      }>;
    }
  | {
      type: "actions";
      block_id?: string;
      elements: Array<{
        type: "button";
        text: { type: "plain_text"; text: string; emoji?: boolean };
        url?: string;
        action_id?: string;
        value?: string;
        style?: "primary" | "danger";
      }>;
    };

export type TSlackPayload = {
  text: string;
  blocks: TSlackBlock[];
  attachments?: Array<{ color: string; blocks: TSlackBlock[] }>;
};
