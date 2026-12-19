import { v5 as uuidv5 } from "uuid";

import { TPamSessions } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";
import { sanitizeLogPayload } from "@app/lib/validator/log-safe-text";

export enum PamSessionActivityEventType {
  Command = "pam-session-activity-command",
  Query = "pam-session-activity-query",
  Request = "pam-session-activity-request",
  Output = "pam-session-activity-output",
  Response = "pam-session-activity-response",
  Skipped = "pam-session-activity-skipped"
}

export enum PamSessionActivitySkipReason {
  ChunkTooLarge = "chunk-too-large",
  TooManyEvents = "too-many-events",
  ExportFailed = "export-failed"
}

export type TPamSessionActivityMetadata = {
  sessionId: string;
  accountId: string | null;
  accountName: string;
  accountType: string;
  folderName: string | null;
  host: string | null;
  channel?: string;
  command?: string;
  query?: string;
  blocked?: boolean;
  requestId?: string;
  method?: string;
  url?: string;
  status?: string;
  chunkIndex?: number;
  reason?: PamSessionActivitySkipReason;
  skippedEvents?: number;
  // Streams that don't include output receive the event without these two.
  output?: string;
  body?: string;
};

// Mirrors audit log rows so a SIEM's audit log rules also parse these.
export type TPamSessionActivityEventRecord = {
  id: string;
  createdAt: string;
  orgId: string;
  projectId: string;
  actor: ActorType.USER | ActorType.IDENTITY;
  actorMetadata:
    | { userId: string | null; email: string | null; username: string }
    | { identityId: string | null; name: string };
  ipAddress: string | null;
  userAgent: string | null;
  eventType: PamSessionActivityEventType;
  eventMetadata: TPamSessionActivityMetadata;
};

export type TPamSessionActivitySession = Pick<
  TPamSessions,
  | "id"
  | "projectId"
  | "accountId"
  | "accountName"
  | "accountType"
  | "folderName"
  | "selectedHost"
  | "userId"
  | "identityId"
  | "actorName"
  | "actorEmail"
  | "actorIp"
  | "actorUserAgent"
>;

type TChunk = { session: TPamSessionActivitySession; orgId: string; chunkIndex: number };

type TRecordedEvent = Record<string, unknown>;

type TDraft = Omit<TPamSessionActivityEventRecord, "id">;

// A shared prefix separates these from PAM audit events like pam-session-start.
const EVENT_TYPE_PREFIX = "pam-session-activity-";

// Deterministic, so re-exporting a chunk produces ids the outbox already holds.
const ID_NAMESPACE = "587472a7-81a3-436d-8bf2-0017552f67a4";

// Bounds the event loop time one chunk can take.
const MAX_EVENTS_PER_CHUNK = 50_000;
// Small enough that a full outbox claim of these rows is delivered well inside the stale-claim window.
const MAX_INPUT_CHARS = 16 * 1024;
const MAX_OUTPUT_CHARS = 16 * 1024;
const TRUNCATED_SUFFIX = " [truncated]";

// Strings the gateway writes into recordings.
const EXEC_PROMPT_PREFIX = "$ ";
const BLOCKED_NOTICE = "[BLOCKED] Command not permitted";
const EXEC_BLOCKED_SUFFIX = `\n${BLOCKED_NOTICE}`;
const BLOCKED_STATEMENT_PREFIX = "BLOCKED: ";

const OUTPUT_ONLY_EVENT_TYPES = new Set([PamSessionActivityEventType.Output, PamSessionActivityEventType.Response]);

// What a PAM session did, as streams receive it. Wraps its record whole: it is the stream payload stored in the
// outbox and sent to SIEMs as is, so an unchanged event goes out exactly as it was stored.
export class PamSessionActivityEvent {
  private constructor(private readonly record: TPamSessionActivityEventRecord) {}

  static restore(record: TPamSessionActivityEventRecord): PamSessionActivityEvent {
    return new PamSessionActivityEvent(record);
  }

  static isActivityEvent(payload: Record<string, unknown>): boolean {
    return typeof payload.eventType === "string" && payload.eventType.startsWith(EVENT_TYPE_PREFIX);
  }

  // Lets a SIEM see the gap instead of silently missing events.
  static skipped({
    session,
    orgId,
    chunkIndex,
    reason,
    skippedEvents
  }: TChunk & { reason: PamSessionActivitySkipReason; skippedEvents?: number }): PamSessionActivityEvent {
    return new PamSessionActivityEvent(
      sanitizeLogPayload({
        id: PamSessionActivityEvent.eventId(session.id, chunkIndex, `skipped-${reason}`),
        ...PamSessionActivityEvent.eventBase(session, orgId),
        createdAt: new Date().toISOString(),
        eventType: PamSessionActivityEventType.Skipped,
        eventMetadata: { ...PamSessionActivityEvent.sessionMetadata(session), chunkIndex, reason, skippedEvents }
      })
    );
  }

  // The activity in one chunk of a session recording, as the gateway recorded it.
  static fromRecording({
    session,
    orgId,
    chunkIndex,
    events
  }: TChunk & { events: unknown[] }): PamSessionActivityEvent[] {
    const base = PamSessionActivityEvent.eventBase(session, orgId);
    const sessionMetadata = PamSessionActivityEvent.sessionMetadata(session);

    const activity: TDraft[] = [];

    // A terminal renders one output event per line, so consecutive lines are sent as one event.
    let output: { createdAt: string; channel?: string; lines: string[]; chars: number } | null = null;

    const flushOutput = () => {
      if (!output) return;
      activity.push({
        ...base,
        createdAt: output.createdAt,
        eventType: PamSessionActivityEventType.Output,
        eventMetadata: {
          ...sessionMetadata,
          channel: output.channel,
          output: PamSessionActivityEvent.truncate(output.lines.join("\n"), MAX_OUTPUT_CHARS)
        }
      });
      output = null;
    };

    const push = (
      createdAt: string,
      eventType: PamSessionActivityEventType,
      metadata: Partial<TPamSessionActivityMetadata>
    ) => {
      flushOutput();
      activity.push({ ...base, createdAt, eventType, eventMetadata: { ...sessionMetadata, ...metadata } });
    };

    for (const event of events.slice(0, MAX_EVENTS_PER_CHUNK)) {
      if (PamSessionActivityEvent.isRecordedEvent(event)) {
        const createdAt = PamSessionActivityEvent.toIsoTimestamp(event.timestamp);

        if (typeof event.input === "string" && event.eventType === undefined) {
          const result = PamSessionActivityEvent.optionalString(event.output);
          push(createdAt, PamSessionActivityEventType.Query, {
            query: PamSessionActivityEvent.truncate(event.input, MAX_INPUT_CHARS),
            ...(result?.startsWith(BLOCKED_STATEMENT_PREFIX) ? { blocked: true } : {}),
            ...(result ? { output: PamSessionActivityEvent.truncate(result, MAX_OUTPUT_CHARS) } : {})
          });
        } else if (event.eventType === "request" || event.eventType === "response") {
          const body = PamSessionActivityEvent.decodeBytes(event.body);
          const url = PamSessionActivityEvent.optionalString(event.url);
          const isRequest = event.eventType === "request";
          push(createdAt, isRequest ? PamSessionActivityEventType.Request : PamSessionActivityEventType.Response, {
            requestId: PamSessionActivityEvent.optionalString(event.requestId),
            ...(isRequest
              ? {
                  method: PamSessionActivityEvent.optionalString(event.method),
                  url: url && PamSessionActivityEvent.truncate(url, MAX_INPUT_CHARS)
                }
              : { status: PamSessionActivityEvent.optionalString(event.status) }),
            ...(body ? { body: PamSessionActivityEvent.truncate(body, MAX_OUTPUT_CHARS) } : {})
          });
        } else if ((event.eventType === "input" || event.eventType === "output") && event.channelType !== "rdp") {
          const channel = PamSessionActivityEvent.optionalString(event.channelType);
          const command = PamSessionActivityEvent.toTerminalCommand(event, channel);

          if (command) {
            push(createdAt, PamSessionActivityEventType.Command, {
              channel,
              command: PamSessionActivityEvent.truncate(command.command, MAX_INPUT_CHARS),
              ...(command.blocked ? { blocked: true } : {})
            });
          } else if (event.eventType === "output") {
            const line = PamSessionActivityEvent.decodeBytes(event.data);
            const previous = activity[activity.length - 1];

            // On an exec channel the notice is about a line of input, which isn't streamed.
            if (
              event.blocked === true &&
              channel !== "exec" &&
              !output &&
              previous?.eventType === PamSessionActivityEventType.Command
            ) {
              previous.eventMetadata.blocked = true;
            } else {
              if (output && (output.channel !== channel || output.chars + line.length > MAX_OUTPUT_CHARS)) {
                flushOutput();
              }
              if (!output) output = { createdAt, channel, lines: [], chars: 0 };
              output.lines.push(line);
              output.chars += line.length + 1;
            }
          }
        }
      }
    }
    flushOutput();

    const built = activity.map(
      (draft, index) =>
        new PamSessionActivityEvent(
          sanitizeLogPayload({ id: PamSessionActivityEvent.eventId(session.id, chunkIndex, index), ...draft })
        )
    );

    if (events.length > MAX_EVENTS_PER_CHUNK) {
      built.push(
        PamSessionActivityEvent.skipped({
          session,
          orgId,
          chunkIndex,
          reason: PamSessionActivitySkipReason.TooManyEvents,
          skippedEvents: events.length - MAX_EVENTS_PER_CHUNK
        })
      );
    }

    return built;
  }

  // What a stream receives of this event, or null for nothing. Results and bodies go only to streams that include
  // output.
  forStream(includeOutput: boolean): PamSessionActivityEvent | null {
    if (includeOutput) return this;
    if (OUTPUT_ONLY_EVENT_TYPES.has(this.record.eventType)) return null;
    if (this.record.eventMetadata.output === undefined && this.record.eventMetadata.body === undefined) return this;

    const eventMetadata = { ...this.record.eventMetadata };
    delete eventMetadata.output;
    delete eventMetadata.body;
    return new PamSessionActivityEvent({ ...this.record, eventMetadata });
  }

  toJSON(): TPamSessionActivityEventRecord {
    return this.record;
  }

  private static isRecordedEvent(value: unknown): value is TRecordedEvent {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  private static truncate(value: string, maxChars: number): string {
    return value.length > maxChars ? `${value.slice(0, maxChars)}${TRUNCATED_SUFFIX}` : value;
  }

  // The gateway JSON-encodes byte fields (terminal data, HTTP bodies) as base64.
  private static decodeBytes(value: unknown): string {
    return typeof value === "string" ? Buffer.from(value, "base64").toString("utf8") : "";
  }

  private static optionalString(value: unknown): string | undefined {
    return typeof value === "string" && value ? value : undefined;
  }

  private static toIsoTimestamp(value: unknown): string {
    const date = typeof value === "string" ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : new Date().toISOString();
  }

  private static eventId(sessionId: string, chunkIndex: number, position: number | string): string {
    return uuidv5(`${sessionId}|${chunkIndex}|${position}`, ID_NAMESPACE);
  }

  // Identities have no email, which marks a deleted identity whose id was nulled.
  private static eventBase(session: TPamSessionActivitySession, orgId: string) {
    const actor: Pick<TPamSessionActivityEventRecord, "actor" | "actorMetadata"> =
      session.identityId || (!session.userId && !session.actorEmail)
        ? {
            actor: ActorType.IDENTITY,
            actorMetadata: { identityId: session.identityId ?? null, name: session.actorName }
          }
        : {
            actor: ActorType.USER,
            actorMetadata: {
              userId: session.userId ?? null,
              email: session.actorEmail || null,
              username: session.actorEmail || session.actorName
            }
          };
    return {
      orgId,
      projectId: session.projectId,
      ...actor,
      ipAddress: session.actorIp || null,
      userAgent: session.actorUserAgent || null
    };
  }

  private static sessionMetadata(session: TPamSessionActivitySession): TPamSessionActivityMetadata {
    return {
      sessionId: session.id,
      accountId: session.accountId ?? null,
      accountName: session.accountName,
      accountType: session.accountType,
      folderName: session.folderName ?? null,
      host: session.selectedHost ?? null
    };
  }

  // Other input is stdin, forwarded traffic or unechoed typing such as passwords, so it is never streamed.
  private static toTerminalCommand(
    event: TRecordedEvent,
    channel?: string
  ): { command: string; blocked: boolean } | null {
    if (event.eventType === "output") {
      const command = PamSessionActivityEvent.optionalString(event.command);
      return command ? { command, blocked: false } : null;
    }

    const text = PamSessionActivityEvent.decodeBytes(event.data);
    if (channel === "sftp") return text ? { command: text, blocked: false } : null;
    if (channel !== "exec" || !text.startsWith(EXEC_PROMPT_PREFIX)) return null;

    const command = text.slice(EXEC_PROMPT_PREFIX.length);
    // A command's own text can end with the notice, so only the gateway's flag marks it blocked.
    return event.blocked === true && command.endsWith(EXEC_BLOCKED_SUFFIX)
      ? { command: command.slice(0, -EXEC_BLOCKED_SUFFIX.length), blocked: true }
      : { command, blocked: false };
  }
}
