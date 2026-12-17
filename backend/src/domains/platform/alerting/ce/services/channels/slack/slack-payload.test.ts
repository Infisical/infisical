import { describe, expect, test } from "vitest";

import type { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { AlertMessageOutcome } from "../../../models/enums";
import { TAlertMessageResolution } from "../../dependencies";
import { buildResolvedSlackPayload } from "./slack-payload";

const RESOLVED_AT = new Date("2026-11-27T19:13:00.000Z");

const original: TSlackPayload = {
  text: "PAM Access Request Alert: requests - Carol requested access",
  blocks: [{ type: "header", text: { type: "plain_text", text: "PAM Access Request Alert: requests" } }],
  attachments: [{ color: "#1f6feb", blocks: [{ type: "section", text: { type: "mrkdwn", text: "Carol requested" } }] }]
};

const approved: TAlertMessageResolution = {
  outcome: AlertMessageOutcome.Approved,
  resolvedAt: RESOLVED_AT,
  actorName: "Bernie",
  comment: "ok"
};

describe("buildResolvedSlackPayload", () => {
  test("should add the outcome, who decided and when, and recolor the message", () => {
    // Action
    const resolved = buildResolvedSlackPayload(original, {
      outcome: AlertMessageOutcome.Denied,
      resolvedAt: RESOLVED_AT,
      actorName: "Bernie <admin>",
      comment: "Not now"
    });

    // Assert
    expect(resolved.text).toBe(`❌ Denied: ${original.text}`);
    expect(resolved.blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "❌ Denied · PAM Access Request Alert: requests" }
    });
    expect(resolved.blocks).toContainEqual({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Denied* by Bernie &lt;admin&gt; · <!date^1795806780^{date_short_pretty} at {time}|Fri, 27 Nov 2026 19:13:00 GMT>"
      }
    });
    expect(resolved.blocks.at(-1)).toEqual({
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: [{ type: "text", text: "Reviewer Comment", style: { bold: true } }] },
        { type: "rich_text_quote", elements: [{ type: "text", text: "Not now" }] }
      ]
    });
    expect(resolved.attachments?.[0]).toEqual({ ...original.attachments?.[0], color: "#da3633" });
  });

  test("should keep user text on one line without Slack formatting, so it can't pass for a decision", () => {
    // Action
    const resolved = buildResolvedSlackPayload(original, {
      outcome: AlertMessageOutcome.BreakGlass,
      resolvedAt: RESOLVED_AT,
      actorName: "*Carol*\nTester",
      comment: "urgent fix\n*✅ Approved* by alice"
    });

    // Assert
    expect(JSON.stringify(resolved.blocks.at(-2))).toContain("by Carol Tester ·");
    expect(resolved.blocks.at(-1)).toEqual({
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: [{ type: "text", text: "Break-Glass Reason", style: { bold: true } }] },
        { type: "rich_text_quote", elements: [{ type: "text", text: "urgent fix *✅ Approved* by alice" }] }
      ]
    });
  });

  test("should never cut the header through an emoji", () => {
    // Action
    const resolved = buildResolvedSlackPayload(
      { ...original, blocks: [{ type: "header", text: { type: "plain_text", text: `${"x".repeat(135)}🔐🔐🔐` } }] },
      approved
    );

    // Assert
    const header = resolved.blocks[0] as { text: { text: string } };
    const isLoneSurrogate = (char: string) =>
      (char.codePointAt(0) ?? 0) >= 0xd800 && (char.codePointAt(0) ?? 0) <= 0xdfff;
    expect(header.text.text.length).toBeLessThanOrEqual(150);
    expect(header.text.text.endsWith("x…")).toBe(true);
    expect([...header.text.text].some(isLoneSurrogate)).toBe(false);
  });

  test("should keep a long alert name within Slack's header limit", () => {
    // Setup
    const longHeader: TSlackPayload = {
      ...original,
      blocks: [{ type: "header", text: { type: "plain_text", text: `PAM Access Request Alert: ${"x".repeat(200)}` } }]
    };

    // Action
    const resolved = buildResolvedSlackPayload(longHeader, approved);

    // Assert
    const { text } = (resolved.blocks[0] as { text: { text: string } }).text;
    expect(text.startsWith("✅ Approved · PAM Access Request Alert")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(150);
  });

  test("should truncate a long comment", () => {
    // Action
    const resolved = buildResolvedSlackPayload(original, { ...approved, comment: "x".repeat(5000) });

    // Assert
    const { text } = (resolved.blocks.at(-1) as { elements: { elements: { text: string }[] }[] }).elements[1]
      .elements[0];
    expect(text.length).toBeLessThan(1100);
    expect(text.endsWith("…")).toBe(true);
  });

  test("should show a cancellation without an actor or comment", () => {
    // Action
    const resolved = buildResolvedSlackPayload(original, {
      outcome: AlertMessageOutcome.Cancelled,
      resolvedAt: RESOLVED_AT,
      comment: "ignored"
    });

    // Assert
    expect(resolved.blocks).toHaveLength(original.blocks.length + 1);
    expect(JSON.stringify(resolved.blocks.at(-1))).toContain("*Cancelled* · ");
    expect(JSON.stringify(resolved.blocks[0])).toContain("🚫 Cancelled · PAM Access Request Alert");
  });
});
