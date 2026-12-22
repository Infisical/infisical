import { TSlackMessage, TSlackOption } from "@app/domains/platform/workflow-integrations/ce/module";
import { formatDurationSeconds, toExactDurationString } from "@app/lib/ms";
import { ApprovalAccessStatus } from "@app/services/approval-policy/approval-policy-types";

export const PAM_SLACK_PREFIX = "pam_";

export enum PamSlackAction {
  Account = "pam_account",
  Organization = "pam_organization",
  Cancel = "pam_cancel",
  RequestAgain = "pam_request_again",
  Link = "pam_link"
}

export const PAM_SLACK_REQUEST_CALLBACK_ID = "pam_request";
export const PAM_SLACK_DURATION_BLOCK_ID = "duration";
export const PAM_SLACK_REASON_BLOCK_ID = "reason";
export const PAM_SLACK_INPUT_ACTION_ID = "value";
export const PAM_SLACK_ACCOUNT_BLOCK_ID = "account";
export const PAM_SLACK_ORGANIZATION_BLOCK_ID = "organization";
export const PAM_SLACK_MAX_REASON_LENGTH = 500;
const MAX_DECISION_TEXT_LENGTH = 1000;
const MAX_APPROVERS_TEXT_LENGTH = 1000;

const MAX_SELECT_OPTIONS = 100;

const DEFAULT_DURATION = "1h";
const DURATION_PRESETS: { value: string; label: string; seconds: number }[] = [
  { value: "15m", label: "15 minutes", seconds: 15 * 60 },
  { value: "1h", label: "1 hour", seconds: 60 * 60 },
  { value: "4h", label: "4 hours", seconds: 4 * 60 * 60 },
  { value: "1d", label: "1 day", seconds: 24 * 60 * 60 },
  { value: "3d", label: "3 days", seconds: 3 * 24 * 60 * 60 },
  { value: "7d", label: "1 week", seconds: 7 * 24 * 60 * 60 }
];

// What the modal carries between Slack's callbacks. Slack returns it as we set it, so it is trusted.
export type TPamSlackModalState = {
  orgId: string;
  integrationId: string;
  slackUserId: string;
  userId?: string;
  // Set when the user picked between organizations.
  orgName?: string;
  accountId?: string;
};

export type TPamSlackOrganizationChoice = { orgId: string; integrationId: string; name: string; slug: string };

export type TPamSlackAccountChoice = {
  id: string;
  name: string;
  folderName: string | null;
  accountType: string;
  requiresApproval: boolean;
  requireReason: boolean;
  requireDevicePosture: boolean;
  maxAccessDurationSeconds: number | null;
  accessStatus: string;
  grantExpiresAt: Date | null;
  pendingRequestId: string | null;
  disabledReason: string | null;
  canLaunch: boolean;
};

// connect is null for account types that can't be opened in a browser.
export type TPamSlackLinks = { request: string; connect: string | null };

const plain = (text: string) => ({ type: "plain_text" as const, text, emoji: true });
const markdown = (text: string) => ({ type: "mrkdwn" as const, text });
const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// Slack renders these characters as markup in mrkdwn text.
export const escapeSlack = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const escapeWithin = (text: string, max: number) => {
  if (escapeSlack(text).length <= max) return escapeSlack(text);
  let escaped = "";
  for (const char of text) {
    const next = escaped + escapeSlack(char);
    if (next.length >= max) break;
    escaped = next;
  }
  return `${escaped}…`;
};

export const accountPath = (account: { folderName: string | null; name: string }) =>
  account.folderName ? `${account.folderName}/${account.name}` : account.name;

const cliCommand = (path: string, requireReason: boolean) => {
  const clean = path.replaceAll("`", "").replaceAll('"', "");
  const reason = requireReason ? ' --reason "<reason>"' : "";
  return `\`infisical pam access ${clean.includes(" ") ? `"${clean}"` : clean}${reason}\``;
};

export const durationOptions = (maxSeconds: number | null) => {
  if (!maxSeconds) return DURATION_PRESETS;
  const capped = DURATION_PRESETS.filter((preset) => preset.seconds <= maxSeconds);
  if (capped.some((preset) => preset.seconds === maxSeconds)) return capped;
  return [
    ...capped,
    { value: toExactDurationString(maxSeconds), label: formatDurationSeconds(maxSeconds), seconds: maxSeconds }
  ];
};

const formatDate = (date: Date) => {
  const seconds = Math.floor(date.getTime() / 1000);
  return `<!date^${seconds}^{date_short_pretty} at {time}|${date.toISOString()}>`;
};

const accountOption = (account: TPamSlackAccountChoice): TSlackOption => ({
  text: plain(truncate(account.name, 75)),
  value: account.id
});

export const accountOptionGroups = (accounts: TPamSlackAccountChoice[]) => {
  const groups = new Map<string, TSlackOption[]>();
  accounts.forEach((account) => {
    const folder = account.folderName ?? "No folder";
    groups.set(folder, [...(groups.get(folder) ?? []), accountOption(account)]);
  });
  return [...groups.entries()].map(([folder, options]) => ({ label: plain(truncate(folder, 75)), options }));
};

const baseModal = (state: TPamSlackModalState) => ({
  type: "modal",
  callback_id: PAM_SLACK_REQUEST_CALLBACK_ID,
  private_metadata: JSON.stringify(state),
  title: plain("Request Access"),
  close: plain("Cancel")
});

const accountPickerBlock = (account?: TPamSlackAccountChoice) => ({
  type: "section",
  block_id: PAM_SLACK_ACCOUNT_BLOCK_ID,
  text: markdown("*Account*"),
  accessory: {
    type: "external_select",
    action_id: PamSlackAction.Account,
    placeholder: plain("Search accounts"),
    min_query_length: 0,
    ...(account ? { initial_option: accountOption(account) } : {})
  }
});

const linkButton = (text: string, url: string, style?: "primary") => ({
  type: "button",
  action_id: `${PamSlackAction.Link}_${text.toLowerCase().replaceAll(" ", "_")}`,
  text: plain(text),
  url,
  ...(style ? { style } : {})
});

export const loadingModal = (state: TPamSlackModalState) => ({
  ...baseModal(state),
  blocks: [{ type: "section", text: markdown("Checking your Infisical account…") }]
});

export const messageModal = (state: TPamSlackModalState, text: string) => ({
  ...baseModal(state),
  close: plain("Close"),
  blocks: [{ type: "section", text: markdown(text) }]
});

const organizationBlocks = (state: TPamSlackModalState) =>
  state.orgName
    ? [{ type: "context", elements: [markdown(`Organization: ${escapeSlack(truncate(state.orgName, 200))}`)] }]
    : [];

const ORGANIZATION_VALUE_SEPARATOR = ":";

export const parseOrganizationValue = (value: string) => {
  const [orgId = "", integrationId = ""] = value.split(ORGANIZATION_VALUE_SEPARATOR);
  return { orgId, integrationId };
};

export const organizationPickerModal = (state: TPamSlackModalState, organizations: TPamSlackOrganizationChoice[]) => ({
  ...baseModal(state),
  blocks: [
    {
      type: "section",
      block_id: PAM_SLACK_ORGANIZATION_BLOCK_ID,
      text: markdown("*Organization*"),
      accessory: {
        type: "static_select",
        action_id: PamSlackAction.Organization,
        placeholder: plain("Select organization"),
        options: organizations.slice(0, MAX_SELECT_OPTIONS).map(({ orgId, integrationId, name, slug }) => ({
          text: plain(truncate(name, 75)),
          description: plain(truncate(slug, 75)),
          value: `${orgId}${ORGANIZATION_VALUE_SEPARATOR}${integrationId}`
        }))
      }
    },
    { type: "context", elements: [markdown("Pick the Infisical organization the account belongs to.")] }
  ]
});

export const accountPickerModal = (state: TPamSlackModalState) => ({
  ...baseModal(state),
  blocks: [
    ...organizationBlocks(state),
    accountPickerBlock(),
    { type: "context", elements: [markdown("Pick the account you need. You can search by name.")] }
  ]
});

export const accountDetailsModal = ({
  state,
  account,
  links,
  approvers,
  needsAutoApprovalInputs = false
}: {
  state: TPamSlackModalState;
  account: TPamSlackAccountChoice;
  links: TPamSlackLinks;
  approvers: string | null;
  needsAutoApprovalInputs?: boolean;
}) => {
  const blocks: unknown[] = [...organizationBlocks(state), accountPickerBlock(account)];
  const note = (text: string, button?: unknown) => {
    blocks.push({ type: "section", text: markdown(text), ...(button ? { accessory: button } : {}) });
    return { ...baseModal(state), close: plain("Close"), blocks };
  };

  const command = cliCommand(escapeSlack(accountPath(account)), account.requireReason);
  const connectNote = (text: string) =>
    !account.requireDevicePosture && links.connect
      ? note(text, linkButton("Connect", links.connect, "primary"))
      : note(`${text} Connect from the Infisical CLI:\n${command}`);

  if (account.disabledReason) return note(escapeSlack(account.disabledReason));
  if (!account.canLaunch) return note("You don't have permission to connect to this account.");
  if (account.pendingRequestId) {
    return note("You already have a pending request for this account.", linkButton("View Request", links.request));
  }
  if (account.requiresApproval && account.accessStatus === ApprovalAccessStatus.Granted) {
    const until = account.grantExpiresAt ? ` until ${formatDate(account.grantExpiresAt)}` : "";
    return connectNote(`You already have access${until}.`);
  }
  if (!account.requiresApproval) return connectNote("This account doesn't need approval.");
  if (account.requireDevicePosture) {
    return note(
      `This account needs a device check, which Slack can't do. Request it from the Infisical CLI:\n${command}`
    );
  }
  if (needsAutoApprovalInputs) {
    return note(
      "This account's approval rules ask for details Slack can't collect, like a ticket. Request it in Infisical.",
      linkButton("Request in Infisical", links.request)
    );
  }

  const options = durationOptions(account.maxAccessDurationSeconds);
  const initial = options.find((option) => option.value === DEFAULT_DURATION) ?? options[options.length - 1];
  blocks.push(
    {
      type: "input",
      block_id: PAM_SLACK_DURATION_BLOCK_ID,
      label: plain("Duration"),
      element: {
        type: "static_select",
        action_id: PAM_SLACK_INPUT_ACTION_ID,
        options: options.map((option) => ({ text: plain(option.label), value: option.value })),
        initial_option: { text: plain(initial.label), value: initial.value }
      },
      ...(account.maxAccessDurationSeconds
        ? { hint: plain(`You can request up to ${formatDurationSeconds(account.maxAccessDurationSeconds)}.`) }
        : {})
    },
    {
      type: "input",
      block_id: PAM_SLACK_REASON_BLOCK_ID,
      optional: !account.requireReason,
      label: plain("Reason"),
      element: {
        type: "plain_text_input",
        action_id: PAM_SLACK_INPUT_ACTION_ID,
        multiline: true,
        max_length: PAM_SLACK_MAX_REASON_LENGTH,
        placeholder: plain("What do you need access for?")
      }
    }
  );
  if (approvers)
    blocks.push({
      type: "context",
      elements: [markdown(`Approvers: ${escapeWithin(approvers, MAX_APPROVERS_TEXT_LENGTH)}`)]
    });

  return { ...baseModal(state), submit: plain("Request"), blocks };
};

export enum PamSlackCardState {
  Pending = "pending",
  Approved = "approved",
  Denied = "denied",
  Cancelled = "cancelled",
  Expired = "expired"
}

export type TPamSlackCard = {
  cardId: string;
  state: PamSlackCardState;
  accountName: string;
  folderName: string | null;
  duration: string;
  reason: string | null;
  links: TPamSlackLinks;
  decidedBy?: string | null;
  comment?: string | null;
  breakGlass?: boolean;
  grantExpiresAt?: Date | null;
  requireReason?: boolean;
};

const decisionText = (verb: string, card: TPamSlackCard) => {
  const by = card.decidedBy ? ` by ${escapeWithin(card.decidedBy, 200)}` : "";
  const comment = card.comment ? `: "${escapeWithin(card.comment, MAX_DECISION_TEXT_LENGTH)}"` : "";
  return `${verb}${by}${comment}.`;
};

const requestAgainButton = (cardId: string) => ({
  type: "actions",
  elements: [{ type: "button", action_id: PamSlackAction.RequestAgain, text: plain("Request Again"), value: cardId }]
});

const CARD_TITLE: Record<PamSlackCardState, string> = {
  [PamSlackCardState.Pending]: "Access request pending",
  [PamSlackCardState.Approved]: "Access request approved",
  [PamSlackCardState.Denied]: "Access request denied",
  [PamSlackCardState.Cancelled]: "Access request cancelled",
  [PamSlackCardState.Expired]: "Access request expired"
};

const CARD_EMOJI: Partial<Record<PamSlackCardState, string>> = {
  [PamSlackCardState.Pending]: ":hourglass_flowing_sand: ",
  [PamSlackCardState.Approved]: ":white_check_mark: ",
  [PamSlackCardState.Denied]: ":no_entry: "
};

export const requestCard = (card: TPamSlackCard): TSlackMessage => {
  const path = accountPath({ folderName: card.folderName, name: card.accountName });
  const fields = [markdown(`*Account*\n${escapeSlack(path)}`), markdown(`*Duration*\n${card.duration}`)];
  const blocks: unknown[] = [
    { type: "section", text: markdown(`${CARD_EMOJI[card.state] ?? ""}*${CARD_TITLE[card.state]}*`) },
    { type: "section", fields }
  ];
  if (card.reason) blocks.push({ type: "section", text: markdown(`*Reason*\n${escapeSlack(card.reason)}`) });

  if (card.state === PamSlackCardState.Pending) {
    blocks.push({
      type: "actions",
      elements: [
        linkButton("View in Infisical", card.links.request),
        {
          type: "button",
          action_id: PamSlackAction.Cancel,
          text: plain("Cancel Request"),
          value: card.cardId,
          style: "danger",
          confirm: {
            title: plain("Cancel this request?"),
            text: plain("Approvers will no longer see it."),
            confirm: plain("Cancel Request"),
            deny: plain("Keep It")
          }
        }
      ]
    });
  } else if (card.state === PamSlackCardState.Approved) {
    const until = card.grantExpiresAt ? ` Access lasts until ${formatDate(card.grantExpiresAt)}.` : "";
    const verb = card.breakGlass ? "Approved with break-glass" : "Approved";
    blocks.push({ type: "context", elements: [markdown(`${decisionText(verb, card)}${until}`)] });
    if (card.links.connect) {
      blocks.push({ type: "actions", elements: [linkButton("Connect in Browser", card.links.connect, "primary")] });
    }
    blocks.push({
      type: "context",
      elements: [markdown(`From a terminal: ${cliCommand(escapeSlack(path), Boolean(card.requireReason))}`)]
    });
  } else if (card.state === PamSlackCardState.Denied) {
    blocks.push(
      { type: "context", elements: [markdown(decisionText("Denied", card))] },
      requestAgainButton(card.cardId)
    );
  } else if (card.state === PamSlackCardState.Expired) {
    blocks.push(
      { type: "context", elements: [markdown("Nobody decided on this request before it expired.")] },
      requestAgainButton(card.cardId)
    );
  }

  return { text: `${CARD_TITLE[card.state]}: ${path}`, blocks };
};

export const decisionReply = (card: TPamSlackCard): TSlackMessage => {
  const path = escapeSlack(accountPath({ folderName: card.folderName, name: card.accountName }));
  const text =
    card.state === PamSlackCardState.Approved
      ? `Your request for ${path} was approved.`
      : `Your request for ${path} was denied.`;
  return { text };
};
