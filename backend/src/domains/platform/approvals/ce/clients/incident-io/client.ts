import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AppConnectionProvider,
  IncidentIoClient,
  incidentIoErrorMessage,
  TIncidentIoConnection,
  TIncidentIoSchedule
} from "@app/domains/platform/app-connections/ce/module";

import { anyOf, AUTO_APPROVAL_MAX_OPTIONS as MAX_OPTIONS } from "../../models/auto-approval-rules";
import {
  AUTO_APPROVAL_REQUESTER_SUBJECT,
  AutoApprovalConstraintValue,
  TAutoApprovalContext,
  TAutoApprovalProvider,
  TAutoApprovalProviderDeps
} from "../../models/auto-approval-types";
import { IncidentIoRequesterConstraint } from "../../models/incident-io-auto-approval-constants";

export type TIncidentIoRequesterFacts = {
  // Only the schedules the policy's rules name
  schedules: { id: string; name: string; onCall: boolean; error: string | null }[];
  // Lowercased names that more than one schedule has
  ambiguousNames: string[];
};

const MAX_CHECKED_SCHEDULES = 20;
const SCHEDULE_ID_REGEX = new RE2("^[0-9A-Z]{26}$");

export class IncidentIoAutoApprovalClient implements TAutoApprovalProvider<TIncidentIoConnection> {
  readonly app = AppConnectionProvider.IncidentIo;

  readonly subjects: TAutoApprovalProvider<TIncidentIoConnection>["subjects"] = {
    [AUTO_APPROVAL_REQUESTER_SUBJECT]: {
      label: "Requester",
      input: null,
      resolve: (conn, id, ctx, valuesByConstraint, deps) => this.readRequester(conn, id, ctx, valuesByConstraint, deps),
      constraints: {
        [IncidentIoRequesterConstraint.OnCall]: {
          label: "is on call in incident.io schedule",
          value: AutoApprovalConstraintValue.Many,
          maxValues: MAX_CHECKED_SCHEDULES,
          listOptions: async (conn, { search, selected }, deps) => {
            const schedules = await this.readSchedules(conn, deps.signal);
            const counts = IncidentIoAutoApprovalClient.countByName(schedules);
            const picked = new Set(selected);
            return schedules
              .filter(({ id, name }) => picked.has(id) || !search || name.toLowerCase().includes(search.toLowerCase()))
              .sort((a, b) => Number(picked.has(b.id)) - Number(picked.has(a.id)) || a.name.localeCompare(b.name))
              .slice(0, MAX_OPTIONS)
              .map(({ id, name }) => ({
                value: id,
                label: (counts.get(name.toLowerCase()) ?? 0) > 1 ? `${name} (${id})` : name
              }));
          },
          describeValues: (facts: TIncidentIoRequesterFacts, values) =>
            values.map((value) => facts.schedules.find((schedule) => schedule.id === value)?.name ?? value),
          test: (facts: TIncidentIoRequesterFacts, values) => {
            const named = IncidentIoAutoApprovalClient.getNamedSchedules(facts.schedules, values, facts.ambiguousNames);
            if (named.some((schedule) => schedule.onCall)) return { pass: true };

            const failed = named.find((schedule) => schedule.error);
            if (failed?.error) return { pass: false, reason: failed.error };

            const ambiguous = values.find((value) => facts.ambiguousNames.includes(value.toLowerCase()));
            if (ambiguous) {
              return {
                pass: false,
                reason: `More than one incident.io schedule is named ${ambiguous}. Pick the schedule again so the rule uses its ID.`
              };
            }

            if (!named.length) return { pass: false, reason: `incident.io has no schedule named ${anyOf(values)}` };

            return { pass: false, reason: `The requester isn't on call in ${anyOf(named.map(({ name }) => name))}` };
          }
        }
      }
    }
  };

  private async readRequester(
    conn: TIncidentIoConnection,
    _id: string | null,
    ctx: TAutoApprovalContext,
    valuesByConstraint: Record<string, string[]>,
    deps: TAutoApprovalProviderDeps
  ): Promise<TIncidentIoRequesterFacts> {
    const values = valuesByConstraint[IncidentIoRequesterConstraint.OnCall] ?? [];
    if (!values.length) return { schedules: [], ambiguousNames: [] };

    const email = ctx.requester.email?.trim().toLowerCase();
    if (!email) throw new RuleViolationError({ message: "The requester has no email address to find in incident.io" });

    const all = await this.readSchedules(conn, deps.signal);
    const counts = IncidentIoAutoApprovalClient.countByName(all);
    const ambiguousNames = [
      ...new Set(
        values
          .filter((value) => !IncidentIoAutoApprovalClient.isScheduleId(value))
          .map((value) => value.toLowerCase())
          .filter((name) => (counts.get(name) ?? 0) > 1)
      )
    ];
    const named = IncidentIoAutoApprovalClient.getNamedSchedules(all, values, ambiguousNames);
    const now = new Date();
    const schedules = await Promise.all(
      named.map(async ({ id, name }) => {
        try {
          const shifts = await new IncidentIoClient(conn).listShiftsAt(id, now, deps.signal);
          const onCall = shifts.some((shift) => shift.user?.email?.trim().toLowerCase() === email);
          return { id, name, onCall, error: null };
        } catch (error) {
          return {
            id,
            name,
            onCall: false,
            error: `Couldn't read who is on call in ${name}: ${incidentIoErrorMessage(error)}`
          };
        }
      })
    );

    return { schedules, ambiguousNames };
  }

  // eslint-disable-next-line class-methods-use-this
  private async readSchedules(conn: TIncidentIoConnection, signal?: AbortSignal): Promise<TIncidentIoSchedule[]> {
    try {
      return await new IncidentIoClient(conn).listSchedules(signal);
    } catch (error) {
      throw new RuleViolationError({
        message: `Couldn't read schedules from incident.io: ${incidentIoErrorMessage(error)}`
      });
    }
  }

  private static countByName(schedules: TIncidentIoSchedule[]) {
    const counts = new Map<string, number>();
    schedules.forEach(({ name }) => {
      const key = name.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    });
    return counts;
  }

  // An ID-shaped value only names the schedule with that ID, even once it's deleted, so no schedule can be named after it
  private static isScheduleId(value: string) {
    return SCHEDULE_ID_REGEX.test(value);
  }

  // A name only counts while no other schedule has it
  private static getNamedSchedules<T extends { id: string; name: string }>(
    schedules: T[],
    values: string[],
    ambiguousNames: string[]
  ) {
    return schedules.filter((schedule) =>
      values.some((value) =>
        IncidentIoAutoApprovalClient.isScheduleId(value)
          ? schedule.id === value
          : schedule.name.toLowerCase() === value.toLowerCase() && !ambiguousNames.includes(value.toLowerCase())
      )
    );
  }
}
