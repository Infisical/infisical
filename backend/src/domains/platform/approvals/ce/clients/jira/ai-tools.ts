import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  isJiraNotFoundError,
  JIRA_ISSUE_KEY_REGEX,
  JiraClient,
  jiraErrorMessage,
  TJiraConnection,
  TJiraIssue,
  TJiraUser
} from "@app/domains/platform/app-connections/ce/module";
import { isBadRequestError } from "@app/lib/errors/guards";

import { defineAiTool } from "../auto-approval-ai-tool-types";

const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_SEARCH_RESULTS = 10;
const MAX_USERS = 5;

const TICKET_FIELDS = [
  "summary",
  "status",
  "issuetype",
  "priority",
  "project",
  "assignee",
  "reporter",
  "labels",
  "created",
  "updated",
  "description"
];
const SEARCH_FIELDS = ["summary", "status", "issuetype", "assignee", "updated"];

const IssueKeySchema = z
  .string()
  .trim()
  .max(64)
  .transform((key) => key.toUpperCase())
  .refine((key) => JIRA_ISSUE_KEY_REGEX.test(key), "Expected a Jira issue key like PAY-123");

// The model reads the message, so a missing ticket names the key it asked for.
const toJiraToolError = (error: unknown, key?: string) => {
  if (key && isJiraNotFoundError(error)) {
    return new RuleViolationError({ message: `${key} doesn't exist, or the Jira connection can't see it` });
  }
  return new RuleViolationError({ message: jiraErrorMessage(error) });
};

type TAdfAttrs = {
  text?: string | null;
  shortName?: string | null;
  url?: string | null;
  alt?: string | null;
  // Jira sends dates as a millisecond epoch, as a number or a string
  timestamp?: number | string | null;
};

type TAdfNode = { type?: string; text?: string; attrs?: TAdfAttrs; content?: TAdfNode[] };

const BLOCK_NODES = new Set([
  "paragraph",
  "heading",
  "listItem",
  "blockquote",
  "codeBlock",
  "tableRow",
  "blockCard",
  "embedCard"
]);

const ISO_DATE_LENGTH = 10;

const toIsoDate = (timestamp: TAdfAttrs["timestamp"]) => {
  if (timestamp === undefined || timestamp === null || timestamp === "") return "";

  const millis = typeof timestamp === "number" ? timestamp : Number(timestamp);
  if (!Number.isFinite(millis)) return "";

  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, ISO_DATE_LENGTH);
};

// Inline and block leaves keep their value in attrs, so walking content alone drops them
const LEAF_NODES = new Map<string, (attrs: TAdfAttrs) => string>([
  ["mention", (attrs) => attrs.text ?? ""],
  ["status", (attrs) => attrs.text ?? ""],
  ["emoji", (attrs) => attrs.text ?? attrs.shortName ?? ""],
  ["inlineCard", (attrs) => attrs.url ?? ""],
  ["blockCard", (attrs) => attrs.url ?? ""],
  ["embedCard", (attrs) => attrs.url ?? ""],
  ["date", (attrs) => toIsoDate(attrs.timestamp)],
  ["media", (attrs) => attrs.alt ?? attrs.url ?? ""],
  ["mediaInline", (attrs) => attrs.alt ?? attrs.url ?? ""],
  ["placeholder", (attrs) => attrs.text ?? ""]
]);

// Two of these side by side are separate values in Jira, so keep them apart in plain text
const INLINE_ATOMS = new Set(["mention", "status", "emoji", "date", "inlineCard", "mediaInline"]);

const isInlineAtom = (node?: TAdfNode) => {
  if (!node?.type) return false;
  return INLINE_ATOMS.has(node.type);
};

const adfToText = (node: TAdfNode): string => {
  let text: string;
  if (node.type === "text") text = node.text ?? "";
  else if (node.type === "hardBreak") text = "\n";
  else {
    const leaf = node.type ? LEAF_NODES.get(node.type) : undefined;
    text = leaf
      ? leaf(node.attrs ?? {})
      : (node.content ?? [])
          .map((child) => ({ node: child, text: adfToText(child) }))
          .filter(({ node: childNode, text: childText }) => childText.length > 0 || !isInlineAtom(childNode))
          .map(({ node: childNode, text: childText }, index, siblings) => {
            const previous = siblings[index - 1];
            const needsSeparator =
              childText.length > 0 &&
              (previous?.text.length ?? 0) > 0 &&
              isInlineAtom(childNode) &&
              isInlineAtom(previous?.node);
            return needsSeparator ? ` ${childText}` : childText;
          })
          .join("");
  }

  return BLOCK_NODES.has(node.type ?? "") ? `${text}\n` : text;
};

export const getJiraDescriptionText = (description: unknown) => {
  let text = "";
  if (typeof description === "string") text = description;
  else if (description && typeof description === "object") text = adfToText(description as TAdfNode);

  text = text.trim();
  return text.length > MAX_DESCRIPTION_LENGTH ? `${text.slice(0, MAX_DESCRIPTION_LENGTH)}... (truncated)` : text;
};

const toPerson = (user?: TJiraUser | null) =>
  user
    ? {
        accountId: user.accountId ?? user.key ?? null,
        displayName: user.displayName ?? null,
        email: user.emailAddress ?? null
      }
    : null;

const toTicket = (issue: TJiraIssue) => ({
  key: issue.key,
  summary: issue.fields?.summary ?? null,
  status: issue.fields?.status?.name ?? null,
  type: issue.fields?.issuetype?.name ?? null,
  priority: issue.fields?.priority?.name ?? null,
  project: issue.fields?.project ? { key: issue.fields.project.key, name: issue.fields.project.name } : null,
  assignee: toPerson(issue.fields?.assignee),
  reporter: toPerson(issue.fields?.reporter),
  labels: issue.fields?.labels ?? [],
  created: issue.fields?.created ?? null,
  updated: issue.fields?.updated ?? null,
  description: getJiraDescriptionText(issue.fields?.description)
});

export const JIRA_AI_TOOLS = {
  get_ticket: defineAiTool({
    description:
      "Get one Jira ticket by key: summary, status, type, priority, project, assignee, reporter, labels, dates and description.",
    inputSchema: z.object({ key: IssueKeySchema.describe("The ticket key, like PAY-123") }),
    run: async (conn: TJiraConnection, { key }, deps) => {
      let issue: TJiraIssue;
      try {
        issue = await new JiraClient(conn, deps).getIssue(key, TICKET_FIELDS);
      } catch (error) {
        throw toJiraToolError(error, key);
      }
      const ticket = toTicket(issue);
      const assignee = ticket.assignee?.displayName ? `, assigned to ${ticket.assignee.displayName}` : ", unassigned";
      return {
        result: ticket,
        summary: `Read ${ticket.key} (${ticket.status ?? "no status"}${assignee})`
      };
    }
  }),
  get_ticket_approvals: defineAiTool({
    description:
      "List the Jira Service Management approvals on a ticket, with each approval's decision (approved, declined or pending) and dates.",
    inputSchema: z.object({ key: IssueKeySchema.describe("The ticket key, like PAY-123") }),
    run: async (conn: TJiraConnection, { key }, deps) => {
      let approvals;
      try {
        approvals = await new JiraClient(conn, deps).listIssueApprovals(key);
      } catch (error) {
        if (isBadRequestError(error)) throw error;
        if (isJiraNotFoundError(error)) {
          throw new RuleViolationError({
            message: `${key} isn't a Jira Service Management request, doesn't exist, or the Jira connection can't see it`
          });
        }
        throw toJiraToolError(error, key);
      }
      const result = approvals.map((approval) => ({
        name: approval.name ?? null,
        decision: approval.finalDecision,
        createdAt: approval.createdDate?.iso8601 ?? null,
        completedAt: approval.completedDate?.iso8601 ?? null
      }));
      return {
        result,
        summary: result.length
          ? `Read ${result.length} approval${result.length === 1 ? "" : "s"} on ${key}`
          : `${key} has no approvals`
      };
    }
  }),
  find_user_by_email: defineAiTool({
    description: "Find Jira users by email address, for example to check whether a ticket's assignee is the requester.",
    inputSchema: z.object({ email: z.string().trim().email().max(320).describe("The email address to look up") }),
    run: async (conn: TJiraConnection, { email }, deps) => {
      let users: TJiraUser[];
      try {
        users = await new JiraClient(conn, deps).findUsersByEmail(email);
      } catch (error) {
        throw toJiraToolError(error);
      }
      const result = users.slice(0, MAX_USERS).map((user) => ({ ...toPerson(user)!, active: user.active ?? null }));
      return {
        result,
        summary: `Found ${result.length} Jira user${result.length === 1 ? "" : "s"} for ${email}`
      };
    }
  }),
  search_tickets: defineAiTool({
    description: `Search Jira tickets with JQL. Returns at most ${MAX_SEARCH_RESULTS} tickets with key, summary, status, type, assignee and last update, and whether more matched.`,
    inputSchema: z.object({
      jql: z
        .string()
        .trim()
        .min(1)
        .max(1000)
        .describe('A JQL query, like project = OPS AND status = "In Progress" ORDER BY updated DESC')
    }),
    run: async (conn: TJiraConnection, { jql }, deps) => {
      let page: Awaited<ReturnType<JiraClient["searchIssues"]>>;
      try {
        page = await new JiraClient(conn, deps).searchIssues({
          jql,
          fields: SEARCH_FIELDS,
          maxResults: MAX_SEARCH_RESULTS
        });
      } catch (error) {
        throw toJiraToolError(error);
      }
      const issues = page.issues.slice(0, MAX_SEARCH_RESULTS).map((issue) => ({
        key: issue.key,
        summary: issue.fields?.summary ?? null,
        status: issue.fields?.status?.name ?? null,
        type: issue.fields?.issuetype?.name ?? null,
        assignee: toPerson(issue.fields?.assignee),
        updated: issue.fields?.updated ?? null
      }));
      return {
        result: { issues, hasMore: page.hasMore },
        summary: `Found ${issues.length}${page.hasMore ? "+" : ""} ticket${issues.length === 1 ? "" : "s"}`
      };
    }
  })
};
