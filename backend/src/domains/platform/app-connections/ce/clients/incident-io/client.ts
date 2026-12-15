import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { IncidentIoConnectionMethod } from "../../models/providers/incident-io/incident-io-connection-enums";
import {
  TIncidentIoConnectionConfig,
  TIncidentIoSchedule,
  TIncidentIoScheduleEntry
} from "../../models/providers/incident-io/incident-io-connection-types";
import { INCIDENT_IO_REQUEST_TIMEOUT_MS, incidentIoErrorMessage } from "./errors";

const INCIDENT_IO_API_URL = "https://api.incident.io";
const INCIDENT_IO_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const INCIDENT_IO_PAGE_SIZE = 100;
const INCIDENT_IO_MAX_PAGES = 20;

export const incidentIoConnectionOption = () => ({
  name: "incident.io" as const,
  app: AppConnectionProvider.IncidentIo as const,
  methods: Object.values(IncidentIoConnectionMethod) as [IncidentIoConnectionMethod.ApiKey]
});

/** Reads on-call schedules from incident.io with one connection's API key. */
export class IncidentIoClient {
  constructor(private readonly connection: Pick<TIncidentIoConnectionConfig, "credentials">) {}

  async validateCredentials() {
    try {
      await this.request("/v2/schedules", { page_size: 1 });
    } catch (error) {
      throw new RuleViolationError({ message: `Unable to validate connection: ${incidentIoErrorMessage(error)}` });
    }

    return this.connection.credentials;
  }

  async listSchedules(signal?: AbortSignal): Promise<TIncidentIoSchedule[]> {
    const schedules: TIncidentIoSchedule[] = [];
    let after: string | undefined;
    let page = 0;

    do {
      // eslint-disable-next-line no-await-in-loop
      const data = await this.request<{
        schedules?: TIncidentIoSchedule[];
        pagination_meta?: { after?: string | null };
      }>("/v2/schedules", { page_size: INCIDENT_IO_PAGE_SIZE, after }, signal);

      schedules.push(...(Array.isArray(data?.schedules) ? data.schedules : []).map(({ id, name }) => ({ id, name })));
      after = data?.pagination_meta?.after || undefined;
      page += 1;
    } while (after && page < INCIDENT_IO_MAX_PAGES);

    // A schedule that wasn't read could share a name with one that was
    if (after) {
      throw new RuleViolationError({
        message: `incident.io has more than ${INCIDENT_IO_PAGE_SIZE * INCIDENT_IO_MAX_PAGES} schedules, more than Infisical can read`
      });
    }

    return schedules;
  }

  // Final entries have overrides merged in, so they match who incident.io shows as on call
  async listShiftsAt(scheduleId: string, at: Date, signal?: AbortSignal): Promise<TIncidentIoScheduleEntry[]> {
    const data = await this.request<{ schedule_entries?: { final?: TIncidentIoScheduleEntry[] } }>(
      "/v2/schedule_entries",
      {
        schedule_id: scheduleId,
        entry_window_start: at.toISOString(),
        entry_window_end: new Date(at.getTime() + 60_000).toISOString()
      },
      signal
    );

    const time = at.getTime();
    const entries = data?.schedule_entries?.final;
    return (Array.isArray(entries) ? entries : []).filter(
      (entry) => Date.parse(entry.start_at) <= time && time < Date.parse(entry.end_at)
    );
  }

  private async request<T>(path: string, params: Record<string, string | number | undefined>, signal?: AbortSignal) {
    const { data } = await request.get<T>(`${INCIDENT_IO_API_URL}${path}`, {
      params,
      headers: { Authorization: `Bearer ${this.connection.credentials.apiKey}`, Accept: "application/json" },
      timeout: INCIDENT_IO_REQUEST_TIMEOUT_MS,
      maxContentLength: INCIDENT_IO_MAX_RESPONSE_BYTES,
      signal
    });
    return data;
  }
}
