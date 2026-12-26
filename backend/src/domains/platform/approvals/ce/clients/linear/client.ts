import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AppConnectionProvider,
  isLinearNotFoundError,
  LINEAR_ISSUE_IDENTIFIER_REGEX,
  LINEAR_SITE_HOST,
  LinearClient,
  linearErrorMessage,
  TLinearConnection,
  TLinearHistoryEntry,
  TLinearIssue,
  TLinearWorkflowState
} from "@app/domains/platform/app-connections/ce/module";
import { isBadRequestError } from "@app/lib/errors/guards";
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
  TAutoApprovalProvider,
  TAutoApprovalProviderDeps
} from "../../models/auto-approval-types";
import { LINEAR_SUBMITTED_ISSUE_SUBJECT, LinearIssueConstraint } from "../../models/linear-auto-approval-constants";

export type TLinearIssueFacts = {
  // Stays the same when the issue moves to another team and gets a new identifier
  issueId: string | null;
  identifier: string;
  status: string | null;
  statusId: string | null;
  // Names of the statuses the policy's rules pick, which rules store by ID
  statusNames: Record<string, string>;
  teamKey: string | null;
  labels: string[];
  createdAt: string | null;
  assignee: { matchesRequester: boolean; reason: string | null } | null;
  statusSetter: { email: string | null; reason: string | null } | null;
};

const MAX_ISSUE_INPUT_LENGTH = 2048;
const MAX_STORED_LABELS = 100;

const ISSUE_FORMAT_MESSAGE = "Enter a Linear issue ID like ENG-123, or a link to the issue";

const withOptionsError = createOptionsErrorWrapper("Linear", linearErrorMessage);

const createdRelativeToChange = createCreatedRelativeToChangeConstraints<TLinearIssueFacts>({
  appName: "Linear",
  noun: "issue",
  getRecord: ({ identifier, createdAt }) => ({ id: identifier, createdAt })
});

export class LinearAutoApprovalClient implements TAutoApprovalProvider<TLinearConnection> {
  readonly app = AppConnectionProvider.Linear;

  readonly subjects: TAutoApprovalProvider<TLinearConnection>["subjects"] = {
    [LINEAR_SUBMITTED_ISSUE_SUBJECT]: {
      label: "Linear issue",
      input: {
        label: "Linear issue",
        placeholder: "ENG-123 or a link to the issue",
        parse: (userInput, conn) => LinearAutoApprovalClient.parseIssue(userInput, conn),
        getUrl: (id, conn) =>
          conn.credentials.workspaceUrlKey
            ? `https://${LINEAR_SITE_HOST}/${encodeURIComponent(conn.credentials.workspaceUrlKey)}/issue/${encodeURIComponent(id)}`
            : `https://${LINEAR_SITE_HOST}/issue/${encodeURIComponent(id)}`
      },
      resolve: (conn, id, ctx, valuesByConstraint, deps) => this.readIssue(conn, id, ctx, valuesByConstraint, deps),
      getStableId: (facts: TLinearIssueFacts) => facts.issueId,
      constraints: {
        [LinearIssueConstraint.AssignedToRequester]: {
          label: "is assigned to the requester",
          value: AutoApprovalConstraintValue.None,
          test: (facts: TLinearIssueFacts) =>
            facts.assignee?.matchesRequester
              ? { pass: true }
              : { pass: false, reason: facts.assignee?.reason ?? "Couldn't check the issue's assignee" }
        },
        [LinearIssueConstraint.Status]: {
          label: "has status",
          value: AutoApprovalConstraintValue.Many,
          listOptions: async (conn, { search, siblings, selected }, deps) => {
            const teamKeys = siblings[LinearIssueConstraint.Team] ?? [];
            const [states, picked] = await withOptionsError("statuses", () =>
              Promise.all([
                new LinearClient(conn).listStatuses({ search, teamKeys }, deps.signal),
                selected.length
                  ? new LinearClient(conn).listStatuses({ ids: selected }, deps.signal)
                  : Promise.resolve([])
              ])
            );
            const byId = new Map([...picked, ...states].map((state) => [state.id, state]));
            return [...byId.values()]
              .slice(0, MAX_OPTIONS)
              .map((state) => ({ value: state.id, label: LinearAutoApprovalClient.describeStatus(state) }));
          },
          test: (facts: TLinearIssueFacts, values) =>
            facts.statusId && values.includes(facts.statusId)
              ? { pass: true }
              : {
                  pass: false,
                  reason: `status isn't ${anyOf(LinearAutoApprovalClient.describeStatusValues(facts, values))}`
                },
          describeValues: (facts: TLinearIssueFacts, values) =>
            LinearAutoApprovalClient.describeStatusValues(facts, values)
        },
        [LinearIssueConstraint.Team]: {
          label: "is in team",
          value: AutoApprovalConstraintValue.Many,
          listOptions: async (conn, { search, selected }, deps) => {
            const [teams, picked] = await withOptionsError("teams", () =>
              Promise.all([
                new LinearClient(conn).listTeams({ search }, deps.signal),
                selected.length
                  ? new LinearClient(conn).listTeams({ keys: selected.map((key) => key.toUpperCase()) }, deps.signal)
                  : Promise.resolve([])
              ])
            );
            const byKey = new Map([...picked, ...teams].map((team) => [team.key, team]));
            return [...byKey.values()]
              .slice(0, MAX_OPTIONS)
              .map(({ key, name }) => ({ value: key, label: `${name} (${key})` }));
          },
          test: (facts: TLinearIssueFacts, values) => testValueIsOneOf(facts.teamKey, values, "team")
        },
        [LinearIssueConstraint.Label]: {
          label: "has label",
          value: AutoApprovalConstraintValue.Many,
          listOptions: async (conn, { search }, deps) => {
            const labels = await withOptionsError("labels", () =>
              new LinearClient(conn).listLabels({ search }, deps.signal)
            );
            return LinearAutoApprovalClient.toNameOptions(labels);
          },
          test: (facts: TLinearIssueFacts, values) => {
            if (facts.labels.some((label) => includesIgnoreCase(values, label))) return { pass: true };
            return { pass: false, reason: `doesn't have label ${anyOf(values)}` };
          }
        },
        [LinearIssueConstraint.StatusSetBy]: {
          label: "had its status set by",
          value: AutoApprovalConstraintValue.Many,
          requires: [
            {
              constraint: LinearIssueConstraint.Status,
              name: "status",
              reason: "passes for any status the person sets, such as Canceled"
            }
          ],
          listOptions: async (conn, { search, selected }, deps) => {
            const [users, picked] = await withOptionsError("users", () =>
              Promise.all([
                new LinearClient(conn).listUsers({ search }, deps.signal),
                selected.length
                  ? new LinearClient(conn).listUsers({ emails: selected }, deps.signal)
                  : Promise.resolve([])
              ])
            );
            const byEmail = new Map(
              [...picked, ...users].map((user) => [user.email.toLowerCase(), user.name || user.displayName || ""])
            );
            return [...byEmail.entries()].slice(0, MAX_OPTIONS).map(([email, name]) => ({
              value: email,
              label: name && name.toLowerCase() !== email ? `${name} (${email})` : email
            }));
          },
          test: (facts: TLinearIssueFacts, values) => {
            const setter = facts.statusSetter;
            if (!setter?.email) return { pass: false, reason: setter?.reason ?? "Couldn't check who set the status" };
            return includesIgnoreCase(values, setter.email)
              ? { pass: true }
              : { pass: false, reason: `status wasn't set by ${anyOf(values)}` };
          }
        },
        [LinearIssueConstraint.CreatedAfterChange]: createdRelativeToChange.after,
        [LinearIssueConstraint.CreatedBeforeChange]: createdRelativeToChange.before
      }
    }
  };

  private async readIssue(
    conn: TLinearConnection,
    id: string | null,
    ctx: TAutoApprovalContext,
    valuesByConstraint: Record<string, string[]>,
    deps: TAutoApprovalProviderDeps
  ): Promise<TLinearIssueFacts> {
    if (!id) throw new RuleViolationError({ message: "No Linear issue was provided" });

    let issue: TLinearIssue;
    try {
      issue = await new LinearClient(conn).getIssue(id, { signal: deps.signal });
    } catch (error) {
      if (isLinearNotFoundError(error)) {
        throw new RuleViolationError({
          message: `Linear issue ${id} doesn't exist, or the Linear connection can't see it`
        });
      }
      if (isBadRequestError(error)) throw error;
      logger.warn({ err: error }, `Couldn't read Linear issue [identifier=${id}]`);
      throw new RuleViolationError({ message: `Couldn't read Linear issue ${id}: ${linearErrorMessage(error)}` });
    }

    const identifier = issue.identifier || id;
    if (issue.trashed) throw new RuleViolationError({ message: `Linear issue ${identifier} is in the trash` });
    if (issue.archivedAt) throw new RuleViolationError({ message: `Linear issue ${identifier} is archived` });

    return {
      issueId: issue.id || null,
      identifier,
      status: issue.state?.name ?? null,
      statusId: issue.state?.id ?? null,
      statusNames: Object.hasOwn(valuesByConstraint, LinearIssueConstraint.Status)
        ? await this.readStatusNames(conn, valuesByConstraint[LinearIssueConstraint.Status], deps)
        : {},
      teamKey: issue.team?.key ?? null,
      labels: (issue.labels?.nodes ?? []).map(({ name }) => name).slice(0, MAX_STORED_LABELS),
      createdAt: issue.createdAt ?? null,
      assignee: Object.hasOwn(valuesByConstraint, LinearIssueConstraint.AssignedToRequester)
        ? LinearAutoApprovalClient.matchAssigneeToRequester({ ...issue, identifier }, ctx)
        : null,
      statusSetter: Object.hasOwn(valuesByConstraint, LinearIssueConstraint.StatusSetBy)
        ? await this.readStatusSetter(conn, { ...issue, identifier }, ctx, deps)
        : null
    };
  }

  // eslint-disable-next-line class-methods-use-this
  private async readStatusSetter(
    conn: TLinearConnection,
    issue: TLinearIssue,
    ctx: TAutoApprovalContext,
    deps: TAutoApprovalProviderDeps
  ): Promise<NonNullable<TLinearIssueFacts["statusSetter"]>> {
    const { identifier } = issue;
    const fail = (reason: string) => ({ email: null, reason });

    let history;
    try {
      history = await new LinearClient(conn).getIssueHistory(issue.id || identifier, deps.signal);
    } catch (error) {
      logger.warn({ err: error }, `Couldn't read Linear issue history [identifier=${identifier}]`);
      return fail(`Couldn't read the history of ${identifier}: ${linearErrorMessage(error)}`);
    }

    const { entries, complete } = history;
    const index = entries.findIndex((entry) => entry.toStateId && entry.toStateId !== entry.fromStateId);
    if (index === -1) {
      // Linear doesn't record changes made in an issue's first three minutes, so the creator can't be credited
      return fail(
        complete
          ? `Linear has no record of anyone changing ${identifier}'s status`
          : `Couldn't find who set the status of ${identifier} in its recent history`
      );
    }
    if (!issue.state?.id || entries[index].toStateId !== issue.state.id) {
      return fail(`${identifier}'s status changed while Infisical was checking it. Submit the request again.`);
    }

    const setter = entries[index].actor;
    if (!setter) {
      const bot = entries[index].botActor?.name;
      return fail(`${identifier}'s status was set by ${bot || "an integration or automation"}, not a person`);
    }

    const email = setter.email?.trim().toLowerCase();
    if (!email) return fail(`Linear doesn't share the email address of whoever set ${identifier}'s status`);
    if (email === ctx.requester.email?.trim().toLowerCase()) {
      return fail(`${identifier}'s status was set by the requester`);
    }
    const later = entries.slice(0, index);
    if (later.some((entry) => LinearAutoApprovalClient.isAssigneeChange(entry)))
      return fail(`${identifier} was reassigned after its status was set`);

    const isSetter = (id?: string | null) => Boolean(setter.id) && id === setter.id;
    // Linear can group description edits by several people into one entry credited to one of them
    const describedByOthers = (entry: TLinearHistoryEntry) =>
      Boolean(entry.updatedDescription) && (entry.descriptionUpdatedBy ?? []).some(({ id }) => !isSetter(id));
    const changedByOthers = [
      ...new Set([
        ...(describedByOthers(entries[index]) ? ["description"] : []),
        ...later.flatMap((entry) => {
          if (!isSetter(entry.actor?.id)) return LinearAutoApprovalClient.listContentChanges(entry);
          return describedByOthers(entry) ? ["description"] : [];
        })
      ])
    ];
    if (changedByOthers.length) {
      return fail(
        `Someone other than whoever set ${identifier}'s status changed its ${changedByOthers.join(", ")} afterward`
      );
    }

    return { email, reason: null };
  }

  // eslint-disable-next-line class-methods-use-this
  private async readStatusNames(
    conn: TLinearConnection,
    ids: string[],
    deps: TAutoApprovalProviderDeps
  ): Promise<Record<string, string>> {
    if (!ids.length) return {};
    try {
      const states = await new LinearClient(conn).listStatuses({ ids }, deps.signal);
      return Object.fromEntries(states.map((state) => [state.id, LinearAutoApprovalClient.describeStatus(state)]));
    } catch (error) {
      logger.warn({ err: error }, "Couldn't read the names of Linear statuses");
      return {};
    }
  }

  private static decodeSegment(segment: string) {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }

  static parseIssue(userInput: string, conn: Pick<TLinearConnection, "credentials">) {
    let trimmed = userInput.trim();
    if (!trimmed || trimmed.length > MAX_ISSUE_INPUT_LENGTH) {
      throw new RuleViolationError({ message: ISSUE_FORMAT_MESSAGE });
    }

    if (LINEAR_ISSUE_IDENTIFIER_REGEX.test(trimmed.toUpperCase())) return trimmed.toUpperCase();
    if (trimmed.toLowerCase().startsWith(`${LINEAR_SITE_HOST}/`)) trimmed = `https://${trimmed}`;

    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new RuleViolationError({ message: ISSUE_FORMAT_MESSAGE });
    }

    if (url.protocol !== "https:" || url.host.toLowerCase() !== LINEAR_SITE_HOST) {
      throw new RuleViolationError({ message: `That link isn't on ${LINEAR_SITE_HOST}. ${ISSUE_FORMAT_MESSAGE}.` });
    }

    // Issue links look like https://linear.app/<workspace>/issue/ENG-123/<title>
    const [workspace, kind, identifier] = url.pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => LinearAutoApprovalClient.decodeSegment(segment));
    const candidate = identifier?.toUpperCase();
    if (kind !== "issue" || !candidate || !LINEAR_ISSUE_IDENTIFIER_REGEX.test(candidate)) {
      throw new RuleViolationError({ message: `That link doesn't point to a Linear issue. ${ISSUE_FORMAT_MESSAGE}.` });
    }

    const { workspaceUrlKey } = conn.credentials;
    if (workspaceUrlKey && workspace.toLowerCase() !== workspaceUrlKey.toLowerCase()) {
      throw new RuleViolationError({
        message: `That link is for the Linear workspace ${workspace}, but this Linear connection is for ${workspaceUrlKey}. Link an issue in ${workspaceUrlKey}, or enter just its ID. If the workspace's URL changed, an admin can update the connection's API key to refresh it.`
      });
    }

    return candidate;
  }

  private static matchAssigneeToRequester(
    issue: TLinearIssue,
    ctx: TAutoApprovalContext
  ): NonNullable<TLinearIssueFacts["assignee"]> {
    const { assignee } = issue;
    if (!assignee) return { matchesRequester: false, reason: `${issue.identifier} isn't assigned to anyone` };

    const assigneeEmail = assignee.email?.trim().toLowerCase();
    if (!assigneeEmail) {
      return {
        matchesRequester: false,
        reason: `Linear doesn't share the email address of ${issue.identifier}'s assignee`
      };
    }

    const email = ctx.requester.email?.trim().toLowerCase();
    return email && assigneeEmail === email
      ? { matchesRequester: true, reason: null }
      : { matchesRequester: false, reason: `${issue.identifier} isn't assigned to the requester` };
  }

  private static isAssigneeChange(entry: TLinearHistoryEntry) {
    return (entry.fromAssigneeId ?? null) !== (entry.toAssigneeId ?? null);
  }

  private static listContentChanges(entry: TLinearHistoryEntry) {
    return [
      entry.toTitle != null && entry.toTitle !== entry.fromTitle ? "title" : null,
      entry.updatedDescription ? "description" : null,
      entry.addedLabelIds?.length || entry.removedLabelIds?.length ? "labels" : null,
      entry.toTeamId != null && entry.toTeamId !== entry.fromTeamId ? "team" : null
    ].filter((field): field is string => field !== null);
  }

  private static describeStatus({ name, team }: TLinearWorkflowState) {
    return team?.key ? `${name} (${team.key})` : name;
  }

  private static describeStatusValues(facts: TLinearIssueFacts, values: string[]) {
    return values.map((value) => facts.statusNames?.[value] ?? value);
  }

  private static toNameOptions(names: string[]) {
    return names.slice(0, MAX_OPTIONS).map((name) => ({ value: name, label: name }));
  }
}
