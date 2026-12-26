import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AuditLogActor,
  AuditLogEventClass,
  EventType,
  resolveEventClassFilter
} from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

const SAFE_METADATA_KEY_RE = new RE2("^[a-zA-Z0-9_]+$");

export type TAuditLogFilterRecord = {
  orgId: string;
  projectId?: string;
  startDate: string;
  endDate: string;
  eventTypes?: EventType[];
  excludedEventTypes?: EventType[];
  // The event classes asked for matched none of the event types asked for.
  matchesNothing: boolean;
  userAgentType?: string;
  actorType?: ActorType;
  actorId?: string;
  eventMetadata?: Record<string, string>;
  environment?: string;
  secretPath?: string;
  secretKey?: string;
};

// Which audit logs a read asks for, in one org. The stores compile it into SQL; the rules about what each field
// means live here so the Postgres and ClickHouse reads agree.
export class AuditLogFilter {
  // The secret filters (environment, path, key) only mean something for these events. The AI filter's system prompt
  // lists them in this order, and it is cached, so keep the order.
  static readonly SECRET_EVENT_TYPES: readonly EventType[] = [
    EventType.GET_SECRET,
    EventType.GET_SECRETS,
    EventType.DELETE_SECRETS,
    EventType.CREATE_SECRETS,
    EventType.UPDATE_SECRETS,
    EventType.CREATE_SECRET,
    EventType.UPDATE_SECRET,
    EventType.DELETE_SECRET,
    EventType.DASHBOARD_LIST_SECRETS,
    EventType.DASHBOARD_GET_SECRET_VALUE,
    EventType.LIST_SECRET_VERSIONS
  ];

  // How far apart a read's start and end may be: the API checks days, the AI filter's model answers in months.
  static readonly MAX_RANGE_DAYS = 93;

  static readonly MAX_RANGE_MONTHS = 3;

  // ClickHouse puts a metadata key into the query as a JSON path, so only these keys are safe there.
  static isSafeMetadataKey(key: string): boolean {
    return SAFE_METADATA_KEY_RE.test(key);
  }

  static includesSecretEvent(eventTypes: readonly EventType[]): boolean {
    return eventTypes.some((type) => AuditLogFilter.SECRET_EVENT_TYPES.includes(type));
  }

  private constructor(
    private readonly filterOrgId: string,
    private readonly filterProjectId: string | undefined,
    private readonly filterStartDate: string,
    private readonly filterEndDate: string,
    private readonly includedEventTypes: EventType[] | undefined,
    private readonly excludedEventTypeList: EventType[] | undefined,
    private readonly isEmpty: boolean,
    private readonly filterUserAgentType: string | undefined,
    private readonly filterActorType: ActorType | undefined,
    private readonly actorId: string | undefined,
    private readonly filterEventMetadata: Record<string, string> | undefined,
    private readonly environment: string | undefined,
    private readonly secretPath: string | undefined,
    private readonly secretKey: string | undefined
  ) {}

  static create(input: {
    orgId: string;
    projectId?: string;
    startDate: string;
    endDate: string;
    eventTypes?: EventType[];
    eventClasses?: AuditLogEventClass[];
    userAgentType?: string;
    actorType?: ActorType;
    actorId?: string;
    eventMetadata?: Record<string, string>;
    environment?: string;
    secretPath?: string;
    secretKey?: string;
  }): AuditLogFilter {
    if (input.actorId && input.actorType && !AuditLogActor.METADATA_ID_KEYS[input.actorType]) {
      throw new RuleViolationError({
        message: `Actor type '${input.actorType}' does not support filtering by actor ID`
      });
    }

    let { eventTypes } = input;
    let excludedEventTypes: EventType[] | undefined;
    let matchesNothing = false;
    if (input.eventClasses?.length) {
      const resolved = resolveEventClassFilter(input.eventClasses, input.eventTypes);
      matchesNothing = !resolved;
      eventTypes = resolved?.eventType;
      excludedEventTypes = resolved?.excludeEventType;
    }

    return AuditLogFilter.restore({ ...input, eventTypes, excludedEventTypes, matchesNothing });
  }

  static restore(record: TAuditLogFilterRecord): AuditLogFilter {
    return new AuditLogFilter(
      record.orgId,
      record.projectId,
      record.startDate,
      record.endDate,
      record.eventTypes,
      record.excludedEventTypes,
      record.matchesNothing,
      record.userAgentType,
      record.actorType,
      record.actorId,
      record.eventMetadata,
      record.environment,
      record.secretPath,
      record.secretKey
    );
  }

  get orgId(): string {
    return this.filterOrgId;
  }

  get projectId(): string | undefined {
    return this.filterProjectId;
  }

  get startDate(): string {
    return this.filterStartDate;
  }

  get endDate(): string {
    return this.filterEndDate;
  }

  get eventTypes(): EventType[] | undefined {
    return this.includedEventTypes?.length ? this.includedEventTypes : undefined;
  }

  get excludedEventTypes(): EventType[] | undefined {
    return this.excludedEventTypeList?.length ? this.excludedEventTypeList : undefined;
  }

  get matchesNothing(): boolean {
    return this.isEmpty;
  }

  get userAgentType(): string | undefined {
    return this.filterUserAgentType;
  }

  get actorType(): ActorType | undefined {
    return this.filterActorType;
  }

  get eventMetadata(): Record<string, string> | undefined {
    return this.filterEventMetadata && Object.keys(this.filterEventMetadata).length
      ? this.filterEventMetadata
      : undefined;
  }

  // The actorMetadata key holding the actor's id: the user's when no actor type is given.
  get actorMetadataMatch(): { key: string; value: string } | undefined {
    if (!this.actorId) return undefined;
    const key = AuditLogActor.METADATA_ID_KEYS[this.filterActorType ?? ActorType.USER];
    return key ? { key, value: this.actorId } : undefined;
  }

  // Only on a project's logs, and only when every event type or one of the secret events is asked for.
  get secretFilters(): { environment?: string; secretPath?: string; secretKey?: string } | undefined {
    if (!this.filterProjectId) return undefined;
    const isSecretRead =
      !this.includedEventTypes?.length || AuditLogFilter.includesSecretEvent(this.includedEventTypes);
    if (!isSecretRead || !(this.environment || this.secretPath || this.secretKey)) return undefined;
    return {
      ...(this.environment && { environment: this.environment }),
      ...(this.secretPath && { secretPath: this.secretPath }),
      ...(this.secretKey && { secretKey: this.secretKey })
    };
  }

  toJSON(): TAuditLogFilterRecord {
    return {
      orgId: this.filterOrgId,
      projectId: this.filterProjectId,
      startDate: this.filterStartDate,
      endDate: this.filterEndDate,
      eventTypes: this.includedEventTypes,
      excludedEventTypes: this.excludedEventTypeList,
      matchesNothing: this.isEmpty,
      userAgentType: this.filterUserAgentType,
      actorType: this.filterActorType,
      actorId: this.actorId,
      eventMetadata: this.filterEventMetadata,
      environment: this.environment,
      secretPath: this.secretPath,
      secretKey: this.secretKey
    };
  }
}
