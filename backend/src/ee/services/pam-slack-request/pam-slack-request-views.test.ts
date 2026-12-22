import { describe, expect, test } from "vitest";

import {
  accountDetailsModal,
  accountOptionGroups,
  durationOptions,
  escapeSlack,
  PamSlackAction,
  PamSlackCardState,
  requestCard,
  TPamSlackAccountChoice,
  TPamSlackCard
} from "./pam-slack-request-views";

const state = { orgId: "org", integrationId: "int", slackUserId: "U1", userId: "user", accountId: "acc" };
const links = { connect: "https://app/connect", request: "https://app/request" };

const account = (overrides: Partial<TPamSlackAccountChoice> = {}): TPamSlackAccountChoice => ({
  id: "acc",
  name: "prod-db",
  folderName: "databases",
  accountType: "postgres",
  requiresApproval: true,
  requireReason: false,
  requireDevicePosture: false,
  maxAccessDurationSeconds: null,
  accessStatus: "none",
  grantExpiresAt: null,
  pendingRequestId: null,
  disabledReason: null,
  canLaunch: true,
  ...overrides
});

const card = (overrides: Partial<TPamSlackCard> = {}): TPamSlackCard => ({
  cardId: "card",
  orgId: "org",
  state: PamSlackCardState.Pending,
  accountName: "prod-db",
  folderName: "databases",
  duration: "1h",
  reason: null,
  links,
  ...overrides
});

const blockText = (view: { blocks: unknown[] }) => JSON.stringify(view.blocks);

describe("durationOptions", () => {
  test("offers every preset without a maximum", () => {
    expect(durationOptions(null).map((option) => option.value)).toEqual(["15m", "1h", "4h", "1d", "3d", "7d"]);
  });

  test("caps the presets at the template maximum", () => {
    expect(durationOptions(4 * 3600).map((option) => option.value)).toEqual(["15m", "1h", "4h"]);
  });

  test("adds the maximum itself when it is not a preset", () => {
    const options = durationOptions(2 * 3600);
    expect(options.map((option) => option.value)).toEqual(["15m", "1h", "2h"]);
    expect(options[options.length - 1].seconds).toBe(7200);
  });

  test("labels a maximum that is not a preset the way the web UI does", () => {
    expect(durationOptions(2 * 3600).at(-1)).toMatchObject({ value: "2h", label: "2 hours" });
    expect(durationOptions(90 * 60).at(-1)).toMatchObject({ value: "90m", label: "90 minutes" });
  });

  test("offers minutes for a maximum below the first preset", () => {
    expect(durationOptions(10 * 60).map((option) => option.value)).toEqual(["10m"]);
  });
});

describe("escapeSlack", () => {
  test("escapes Slack markup", () => {
    expect(escapeSlack("<@U1> & <!channel>")).toBe("&lt;@U1&gt; &amp; &lt;!channel&gt;");
  });
});

describe("accountOptionGroups", () => {
  test("groups accounts by folder", () => {
    const groups = accountOptionGroups([
      account({ id: "a", folderName: "databases" }),
      account({ id: "b", folderName: null }),
      account({ id: "c", folderName: "databases" })
    ]);
    expect(groups.map((group) => [group.label.text, group.options.map((option) => option.value)])).toEqual([
      ["databases", ["a", "c"]],
      ["No folder", ["b"]]
    ]);
  });
});

describe("accountDetailsModal", () => {
  test("shows the request form with the default duration and approvers", () => {
    const view = accountDetailsModal({ state, account: account(), links, approvers: "Alice, Bob" });
    expect(view).toHaveProperty("submit.text", "Request");
    const text = blockText(view);
    expect(text).toContain('"initial_option":{"text":{"type":"plain_text","text":"1 hour","emoji":true},"value":"1h"}');
    expect(text).toContain('"optional":true');
    expect(text).toContain("Approvers: Alice, Bob");
  });

  test("says how long the account allows when it has a maximum", () => {
    const view = accountDetailsModal({
      state,
      account: account({ maxAccessDurationSeconds: 4 * 3600 }),
      links,
      approvers: null
    });
    expect(blockText(view)).toContain('"hint":{"type":"plain_text","text":"You can request up to 4 hours."');
  });

  test("long approver names full of escaped characters still fit Slack", () => {
    const view = accountDetailsModal({ state, account: account(), links, approvers: "&".repeat(700) });
    expect(blockText(view).split("&amp;")).toHaveLength(200);
  });

  test("has no duration hint without a maximum", () => {
    const view = accountDetailsModal({ state, account: account(), links, approvers: null });
    expect(blockText(view)).not.toContain("You can request up to");
  });

  test("makes the reason required when the template does", () => {
    const view = accountDetailsModal({ state, account: account({ requireReason: true }), links, approvers: null });
    expect(blockText(view)).toContain('"optional":false');
  });

  test("defaults to the maximum when it is below one hour", () => {
    const view = accountDetailsModal({
      state,
      account: account({ maxAccessDurationSeconds: 15 * 60 }),
      links,
      approvers: null
    });
    expect(blockText(view)).toContain('"initial_option":{"text":{"type":"plain_text","text":"15 minutes"');
  });

  test.each([
    ["a device check", account({ requireDevicePosture: true }), "infisical pam access databases/prod-db --org org"],
    ["no approval", account({ requiresApproval: false }), "doesn't need approval"],
    ["an active grant", account({ accessStatus: "granted" }), "You already have access"],
    ["a pending request", account({ pendingRequestId: "req" }), "pending request"],
    ["a disabled account", account({ disabledReason: "Account is <disabled>" }), "Account is &lt;disabled&gt;"],
    ["no launch permission", account({ canLaunch: false }), "don't have permission to connect"]
  ])("offers no request form for %s", (_name, choice, expected) => {
    const view = accountDetailsModal({ state, account: choice, links, approvers: null });
    expect(view).not.toHaveProperty("submit");
    expect(blockText(view)).toContain(expected);
  });

  test("points to Infisical when the approval rules need inputs Slack can't collect", () => {
    const view = accountDetailsModal({
      state,
      account: account(),
      links,
      approvers: "Alice",
      needsAutoApprovalInputs: true
    });
    expect(view).not.toHaveProperty("submit");
    expect(blockText(view)).toContain("details Slack can't collect");
    expect(blockText(view)).toContain("Request in Infisical");
  });

  test("a pending request wins over the device check", () => {
    const view = accountDetailsModal({
      state,
      account: account({ requireDevicePosture: true, pendingRequestId: "req" }),
      links,
      approvers: null
    });
    expect(blockText(view)).toContain("pending request");
  });

  test("an active grant on a device-checked account points to the CLI", () => {
    const view = accountDetailsModal({
      state,
      account: account({ requireDevicePosture: true, accessStatus: "granted" }),
      links,
      approvers: null
    });
    const text = blockText(view);
    expect(text).toContain("You already have access");
    expect(text).toContain("infisical pam access databases/prod-db --org org");
    expect(text).not.toContain("https://app/connect");
  });

  test("a CLI-only account gets the CLI command instead of Connect", () => {
    const view = accountDetailsModal({
      state,
      account: account({ requiresApproval: false }),
      links: { ...links, connect: null },
      approvers: null
    });
    expect(blockText(view)).toContain("infisical pam access databases/prod-db --org org");
  });

  test("keeps the modal state in private_metadata", () => {
    const view = accountDetailsModal({ state, account: account(), links, approvers: null });
    expect(JSON.parse(view.private_metadata)).toEqual(state);
  });
});

describe("requestCard", () => {
  const actionIds = (message: { blocks?: unknown[] }) =>
    (message.blocks ?? [])
      .flatMap((block) => (block as { elements?: { action_id?: string }[] }).elements ?? [])
      .map((element) => element.action_id)
      .filter(Boolean);

  test("a pending card offers cancel", () => {
    expect(actionIds(requestCard(card()))).toContain(PamSlackAction.Cancel);
  });

  test("an approved card names the approver and the CLI command", () => {
    const message = requestCard(card({ state: PamSlackCardState.Approved, decidedBy: "Alice" }));
    const text = JSON.stringify(message.blocks);
    expect(text).toContain("Approved by Alice.");
    expect(text).toContain("infisical pam access databases/prod-db --org org");
    expect(actionIds(message)).not.toContain(PamSlackAction.Cancel);
  });

  test("an approved card shows the approver's comment", () => {
    const message = requestCard(
      card({ state: PamSlackCardState.Approved, decidedBy: "Alice", comment: "read <only>" })
    );
    expect(JSON.stringify(message.blocks)).toContain('Approved by Alice: \\"read &lt;only&gt;\\".');
  });

  test("a denied card shows the comment and offers request again", () => {
    const message = requestCard(card({ state: PamSlackCardState.Denied, decidedBy: "Bob", comment: "not now" }));
    expect(JSON.stringify(message.blocks)).toContain('Denied by Bob: \\"not now\\"');
    expect(actionIds(message)).toEqual([PamSlackAction.RequestAgain]);
  });

  test.each(Object.values(PamSlackCardState))("a %s card has no emoji", (cardState) => {
    const [title] = requestCard(card({ state: cardState })).blocks as { text: { text: string } }[];
    expect(title.text.text.startsWith("*Access request")).toBe(true);
  });

  test("a cancelled card has no buttons", () => {
    expect(actionIds(requestCard(card({ state: PamSlackCardState.Cancelled })))).toEqual([]);
  });

  test("an expired card offers Request Again", () => {
    expect(actionIds(requestCard(card({ state: PamSlackCardState.Expired })))).toEqual([PamSlackAction.RequestAgain]);
  });

  test("an approved card for a CLI-only account has no browser button", () => {
    const message = requestCard(card({ state: PamSlackCardState.Approved, links: { ...links, connect: null } }));
    expect(actionIds(message)).toEqual([]);
    expect(JSON.stringify(message.blocks)).toContain("infisical pam access databases/prod-db --org org");
  });

  test("a break-glass approval says so", () => {
    const message = requestCard(card({ state: PamSlackCardState.Approved, decidedBy: "Riley", breakGlass: true }));
    expect(JSON.stringify(message.blocks)).toContain("Approved with break-glass by Riley.");
  });

  test("a long approver comment is truncated to fit Slack", () => {
    const message = requestCard(card({ state: PamSlackCardState.Denied, decidedBy: "Bob", comment: "x".repeat(5000) }));
    const context = JSON.stringify(message.blocks);
    expect(context).not.toContain("x".repeat(1000));
    expect(context).toContain("x".repeat(999));
  });

  test("a comment full of escaped characters still fits Slack", () => {
    const message = requestCard(card({ state: PamSlackCardState.Denied, decidedBy: "Bob", comment: "&".repeat(800) }));
    const texts = JSON.stringify(message.blocks).split("&amp;");
    expect(texts).toHaveLength(200);
    expect(texts.at(-1)).toContain("…");
  });

  test("the CLI command asks for a reason when the account requires one", () => {
    const message = requestCard(card({ state: PamSlackCardState.Approved, requireReason: true }));
    expect(JSON.stringify(message.blocks)).toContain(
      'infisical pam access databases/prod-db --org org --reason \\"<reason>\\"'
    );
  });

  test("quotes account paths with spaces in the CLI command", () => {
    const message = requestCard(
      card({ state: PamSlackCardState.Approved, folderName: "Team A", accountName: "prod db" })
    );
    expect(JSON.stringify(message.blocks)).toContain('infisical pam access \\"Team A/prod db\\" --org org');
  });

  test("escapes the reason", () => {
    expect(JSON.stringify(requestCard(card({ reason: "<!here>" })).blocks)).toContain("&lt;!here&gt;");
  });
});
