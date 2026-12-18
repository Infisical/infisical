import type WebSocket from "ws";
import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { AuditLogInfo } from "@app/ee/services/audit-log/audit-log-types";
import type { TAiLookupTool, TAiStructuredOutputTool } from "@app/services/ai/ai-structured-output-fns";
import { OrgAiAccess } from "@app/services/ai/ai-types";

export enum SessionEndReason {
  SessionCompleted = "Session duration complete",
  UserQuit = "Goodbye",
  ConnectionLost = "Connection lost",
  SetupFailed = "Failed to establish connection",
  IdleTimeout = "Session closed due to inactivity",
  SessionLimitReached = "Maximum concurrent sessions reached",
  ApprovalRevoked = "Your approved access is no longer active",
  AccessRevoked = "Your access to this account is no longer active",
  Terminated = "This session was terminated",
  ReplyTooLarge = "The reply was too large to read safely. Use the Infisical CLI for data this size"
}

export enum TerminalServerMessageType {
  Ready = "ready",
  Output = "output",
  SessionEnd = "session_end"
}

export const WebSocketServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.enum([TerminalServerMessageType.Ready, TerminalServerMessageType.Output]),
    data: z.string(),
    prompt: z.string().default(""),
    aiQueryAssist: z.boolean().optional(),
    aiQueryAssistAccess: z.nativeEnum(OrgAiAccess).optional()
  }),
  z.object({
    type: z.literal(TerminalServerMessageType.SessionEnd),
    reason: z.nativeEnum(SessionEndReason)
  })
]);

export type TWebSocketServerMessage = z.input<typeof WebSocketServerMessageSchema>;

export const DEFAULT_WEB_SESSION_DURATION_MS = 60 * 60 * 1000;
export enum AiGenerationLimit {
  User = "user",
  Org = "org"
}

export const MAX_AI_GENERATIONS_PER_USER_PER_MINUTE = 20;
export const MAX_AI_GENERATIONS_PER_ORG_PER_MINUTE = 100;

export const MAX_WEB_SESSIONS_PER_USER = 5;
export const WS_PING_INTERVAL_MS = 30000;
export const WS_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export type TEarlyBufferedMsg = { data: Buffer; isBinary: boolean };

export type TSessionContext = {
  socket: WebSocket;
  relayPort: number;
  resourceName: string;
  maxRowsReturned: number | null;
  sessionId: string;
  sendMessage: (msg: TWebSocketServerMessage) => void;
  sendSessionEnd: (reason: SessionEndReason) => void;
  isNearSessionExpiry: () => boolean;
  onCleanup: () => void;
  earlyMessages: TEarlyBufferedMsg[];
  releaseEarlyBuffer: () => void;
  getAiAccess: () => Promise<OrgAiAccess>;
  // Resolves to the limit that refused the generation, or null when it may run
  reserveAiGeneration: () => Promise<AiGenerationLimit | null>;
  generateStructuredOutput: <T extends z.AnyZodObject>(args: {
    system: string;
    prompt: string;
    tool: TAiStructuredOutputTool<T>;
    lookups?: TAiLookupTool[];
    signal: AbortSignal;
  }) => Promise<z.infer<T>>;
};

export type TSessionHandlerResult = {
  cleanup: () => Promise<void>;
};

export type TIssueWebSocketTicketDTO = {
  accountId: string;
  projectId: string;
  orgId: string;
  actor: TActorContext;
  actorEmail: string;
  actorName: string;
  tokenVersionId: string;
  accessVersion: number;
  auditLogInfo: AuditLogInfo;
  reason?: string;
  mfaSessionId?: string;
  selectedHost?: string;
  deviceVerificationId?: string;
};
