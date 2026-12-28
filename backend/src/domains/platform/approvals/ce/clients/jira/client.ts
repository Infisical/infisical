import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AppConnectionProvider,
  isJiraNotFoundError,
  JIRA_ISSUE_KEY_REGEX,
  JiraClient,
  jiraErrorMessage,
  TJiraConnection,
  TJiraIssue
} from "@app/domains/platform/app-connections/ce/module";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";

import {
  anyOf,
  AUTO_APPROVAL_MAX_OPTIONS as MAX_OPTIONS,
  createCreatedRelativeToChangeConstraints,
  createOptionsErrorWrapper,
  includesIgnoreCase,
  testValueIsOneOf
} from "../../models/auto-approval-rules";
import {
  AutoApprovalConstraintValue,
  TAutoApprovalContext,
  TAutoApprovalOption,
  TAutoApprovalProvider,
  TAutoApprovalProviderDeps
} from "../../models/auto-approval-types";
import { JIRA_SUBMITTED_TICKET_SUBJECT, JiraTicketConstraint } from "../../models/jira-auto-approval-constants";

export type TJiraTicketFacts = {
  // Stays the same when the ticket moves to another project and gets a new key
  issueId: string | null;
  key: string;
  status: string | null;
  projectKey: string | null;
  issueType: string | null;
  labels: string[];
  createdAt: string | null;
  // Only fetched when a condition in use needs them
  assignee: { matchesRequester: boolean; reason: string | null } | null;
  approval: { approved: boolean; reason: string | null } | null;
};

const JIRA_TICKET_FIELDS = ["status", "project", "issuetype", "labels", "assignee", "created"];
const MAX_TICKET_INPUT_LENGTH = 2048;
const MAX_STORED_LABELS = 100;
const MAX_SIBLING_PROJECTS = 5;

const TICKET_FORMAT_MESSAGE = "Enter a Jira ticket key like PAY-123, or a link to the ticket";

const withOptionsError = createOptionsErrorWrapper("Jira", jiraErrorMessage);

const createdRelativeToChange = createCreatedRelativeToChangeConstraints<TJiraTicketFacts>({
  appName: "Jira",
  noun: "ticket",
  getRecord: ({ key, createdAt }) => ({ id: key, createdAt })
});

export class JiraAutoApprovalClient implements TAutoApprovalProvider<TJiraConnection> {
  readonly app = AppConnectionProvider.Jira;

  readonly subjects: TAutoApprovalProvider<TJiraConnection>["subjects"] = {
    [JIRA_SUBMITTED_TICKET_SUBJECT]: {
      label: "Jira ticket",
      input: {
        label: "Jira ticket",
        placeholder: "PAY-123 or a link to the ticket",
        parse: (userInput, conn) => JiraAutoApprovalClient.parseTicket(userInput, conn),
        getUrl: (id, conn) => `${removeTrailingSlash(conn.credentials.instanceUrl)}/browse/${encodeURIComponent(id)}`
      },
      resolve: (conn, id, ctx, valuesByConstraint, deps) => this.readTicket(conn, id, ctx, valuesByConstraint, deps),
      getStableId: (facts: TJiraTicketFacts) => facts.issueId,
      constraints: {
        [JiraTicketConstraint.AssignedToRequester]: {
          label: "is assigned to the requester",
          value: AutoApprovalConstraintValue.None,
          test: (facts: TJiraTicketFacts) =>
            facts.assignee?.matchesRequester
              ? { pass: true }
              : { pass: false, reason: facts.assignee?.reason ?? "Couldn't check the ticket's assignee" }
        },
        [JiraTicketConstraint.Approved]: {
          label: "is approved in Jira",
          value: AutoApprovalConstraintValue.None,
          test: (facts: TJiraTicketFacts) =>
            facts.approval?.approved
              ? { pass: true }
              : { pass: false, reason: facts.approval?.reason ?? "Couldn't check the ticket's Jira approvals" }
        },
        [JiraTicketConstraint.Status]: {
          label: "has status",
          value: AutoApprovalConstraintValue.Many,
          listOptions: async (conn, { search, siblings }, deps) => {
            const projectKeys = (siblings[JiraTicketConstraint.Project] ?? []).slice(0, MAX_SIBLING_PROJECTS);
            const statuses = await withOptionsError("statuses", () =>
              new JiraClient(conn, deps).listStatuses({ projectKeys })
            );
            return JiraAutoApprovalClient.toNameOptions(statuses, search);
          },
          test: (facts: TJiraTicketFacts, values) => testValueIsOneOf(facts.status, values, "status")
        },
        [JiraTicketConstraint.Project]: {
          label: "is in project",
          value: AutoApprovalConstraintValue.Many,
          listOptions: async (conn, { search }, deps) => {
            const projects = await withOptionsError("projects", () =>
              new JiraClient(conn, deps).listProjects({ search })
            );
            return projects.slice(0, MAX_OPTIONS).map(({ key, name }) => ({ value: key, label: `${name} (${key})` }));
          },
          test: (facts: TJiraTicketFacts, values) => testValueIsOneOf(facts.projectKey, values, "project")
        },
        [JiraTicketConstraint.Type]: {
          label: "is of type",
          value: AutoApprovalConstraintValue.Many,
          listOptions: async (conn, { search, siblings }, deps) => {
            const projectKeys = (siblings[JiraTicketConstraint.Project] ?? []).slice(0, MAX_SIBLING_PROJECTS);
            const issueTypes = await withOptionsError("issue types", () =>
              new JiraClient(conn, deps).listIssueTypes({ projectKeys })
            );
            return JiraAutoApprovalClient.toNameOptions(issueTypes, search);
          },
          test: (facts: TJiraTicketFacts, values) => testValueIsOneOf(facts.issueType, values, "type")
        },
        [JiraTicketConstraint.Label]: {
          label: "has label",
          value: AutoApprovalConstraintValue.Many,
          listOptions: async (conn, { search }, deps) => {
            const labels = await withOptionsError("labels", () => new JiraClient(conn, deps).searchLabels({ search }));
            return labels.slice(0, MAX_OPTIONS).map((label) => ({ value: label, label }));
          },
          test: (facts: TJiraTicketFacts, values) => {
            if (facts.labels.some((label) => includesIgnoreCase(values, label))) return { pass: true };
            return { pass: false, reason: `doesn't have label ${anyOf(values)}` };
          }
        },
        [JiraTicketConstraint.CreatedAfterChange]: createdRelativeToChange.after,
        [JiraTicketConstraint.CreatedBeforeChange]: createdRelativeToChange.before
      }
    }
  };

  private async readTicket(
    conn: TJiraConnection,
    id: string | null,
    ctx: TAutoApprovalContext,
    valuesByConstraint: Record<string, string[]>,
    deps: TAutoApprovalProviderDeps
  ): Promise<TJiraTicketFacts> {
    if (!id) throw new RuleViolationError({ message: "No Jira ticket was provided" });

    let issue: TJiraIssue;
    try {
      issue = await new JiraClient(conn, deps).getIssue(id, JIRA_TICKET_FIELDS);
    } catch (error) {
      if (isJiraNotFoundError(error)) {
        throw new RuleViolationError({
          message: `Jira ticket ${id} doesn't exist, or the Jira connection can't see it`
        });
      }
      if (isBadRequestError(error)) throw error;
      logger.warn({ err: error }, `Couldn't read Jira ticket [issueKey=${id}]`);
      throw new RuleViolationError({ message: `Couldn't read Jira ticket ${id}` });
    }

    const key = issue.key || id;
    const [assignee, approval] = await Promise.all([
      Object.hasOwn(valuesByConstraint, JiraTicketConstraint.AssignedToRequester)
        ? JiraAutoApprovalClient.matchAssigneeToRequester({ ...issue, key }, ctx)
        : null,
      Object.hasOwn(valuesByConstraint, JiraTicketConstraint.Approved) ? this.readLatestApproval(conn, key, deps) : null
    ]);

    return {
      issueId: issue.id || null,
      key,
      status: issue.fields?.status?.name ?? null,
      projectKey: issue.fields?.project?.key ?? null,
      issueType: issue.fields?.issuetype?.name ?? null,
      labels: (issue.fields?.labels ?? []).slice(0, MAX_STORED_LABELS),
      createdAt: issue.fields?.created ?? null,
      assignee,
      approval
    };
  }

  // eslint-disable-next-line class-methods-use-this
  private async readLatestApproval(
    conn: TJiraConnection,
    key: string,
    deps: TAutoApprovalProviderDeps
  ): Promise<NonNullable<TJiraTicketFacts["approval"]>> {
    try {
      const approvals = await new JiraClient(conn, deps).listIssueApprovals(key);
      if (!approvals.length) return { approved: false, reason: `${key} has no approvals in Jira yet` };

      const sorted = [...approvals].sort(
        (a, b) => (a.createdDate?.epochMillis ?? 0) - (b.createdDate?.epochMillis ?? 0)
      );
      return sorted[sorted.length - 1]?.finalDecision === "approved"
        ? { approved: true, reason: null }
        : { approved: false, reason: `${key} isn't approved in Jira` };
    } catch (error) {
      if (isJiraNotFoundError(error)) {
        return {
          approved: false,
          reason: `${key} isn't a Jira Service Management request, or the Jira connection can't see its approvals`
        };
      }
      if (isBadRequestError(error)) return { approved: false, reason: error.message };
      logger.warn({ err: error }, `Couldn't read Jira approvals [issueKey=${key}]`);
      return { approved: false, reason: `Couldn't read Jira approvals on ${key}` };
    }
  }

  private static matchesSearch(search: string | undefined, ...values: string[]) {
    return !search || values.some((value) => value.toLowerCase().includes(search.toLowerCase()));
  }

  private static toNameOptions(names: { name: string }[], search?: string): TAutoApprovalOption[] {
    return names
      .filter(({ name }) => JiraAutoApprovalClient.matchesSearch(search, name))
      .slice(0, MAX_OPTIONS)
      .map(({ name }) => ({ value: name, label: name }));
  }

  static parseTicket(userInput: string, conn: Pick<TJiraConnection, "credentials">) {
    const trimmed = userInput.trim();
    if (!trimmed || trimmed.length > MAX_TICKET_INPUT_LENGTH) {
      throw new RuleViolationError({ message: TICKET_FORMAT_MESSAGE });
    }

    if (JIRA_ISSUE_KEY_REGEX.test(trimmed.toUpperCase())) return trimmed.toUpperCase();

    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new RuleViolationError({ message: TICKET_FORMAT_MESSAGE });
    }

    if (!["http:", "https:"].includes(url.protocol)) {
      throw new RuleViolationError({ message: TICKET_FORMAT_MESSAGE });
    }

    const site = new URL(conn.credentials.instanceUrl);
    if (url.host.toLowerCase() !== site.host.toLowerCase()) {
      throw new RuleViolationError({
        message: `That link is for ${url.host}, but this Jira connection is for ${site.host}. Link a ticket on ${site.host}.`
      });
    }

    const segments = url.pathname
      .split("/")
      .reverse()
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });

    const key = [url.searchParams.get("selectedIssue"), ...segments]
      .map((candidate) => candidate?.toUpperCase())
      .find((candidate): candidate is string => Boolean(candidate && JIRA_ISSUE_KEY_REGEX.test(candidate)));

    if (!key) {
      throw new RuleViolationError({ message: `That link doesn't point to a Jira ticket. ${TICKET_FORMAT_MESSAGE}.` });
    }

    return key;
  }

  private static matchAssigneeToRequester(
    issue: TJiraIssue,
    ctx: TAutoApprovalContext
  ): NonNullable<TJiraTicketFacts["assignee"]> {
    const assignee = issue.fields?.assignee;
    if (!assignee) return { matchesRequester: false, reason: `${issue.key} isn't assigned to anyone` };

    // A hidden email can't be confirmed to be the requester's, so only an exact, visible email matches
    const assigneeEmail = assignee.emailAddress?.trim().toLowerCase();
    if (!assigneeEmail) {
      return { matchesRequester: false, reason: `Jira doesn't share the email address of ${issue.key}'s assignee` };
    }

    const email = ctx.requester.email?.trim().toLowerCase();
    return email && assigneeEmail === email
      ? { matchesRequester: true, reason: null }
      : { matchesRequester: false, reason: `${issue.key} isn't assigned to the requester` };
  }
}
