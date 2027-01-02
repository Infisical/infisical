import crypto from "node:crypto";
import net from "node:net";

import { z } from "zod";

import { OrgAiAccess } from "@app/domains/platform/ai/ce/module";
import { logger } from "@app/lib/logger";

import { createSqlGenerator } from "./pam-data-explorer-sql-generation";
import {
  DataExplorerClientMessageSchema,
  DataExplorerClientMessageType,
  DataExplorerServerMessageType,
  type TSchemaColumn,
  type TTableRef
} from "./pam-data-explorer-ws-types";
import { rawBufferToString, resolveEndReason } from "./pam-web-access-fns";
import { TerminalServerMessageType, TSessionContext, TSessionHandlerResult } from "./pam-web-access-types";

// A query result is capped at 16 MB of rows on the gateway, and the message around it is small
export const MAX_GATEWAY_FRAME_BYTES = 64 * 1024 * 1024;

const GATEWAY_CONNECT_TIMEOUT_MS = 30_000;
// The gateway connects to the resource and checks it before it answers, which can take a login timeout
const GATEWAY_READY_TIMEOUT_MS = 90_000;
const WS_HIGH_WATER_MARK = 1024 * 1024;
// Far more browser input than the gateway can owe while it is reading, so past it the gateway has stopped
const MAX_PENDING_GATEWAY_BYTES = 8 * 1024 * 1024;
const FRAME_HEADER_BYTES = 4;
const GATEWAY_METADATA_TIMEOUT_MS = 60_000;

// The platform writes SQL with the organization's AI model itself and reads the tables and columns it needs from
// the gateway with these. They are not the browser's to send, so the relay drops them.
enum GatewayMetadataRequestType {
  GetTableList = "get-table-list",
  GetColumnsForTables = "get-columns-for-tables"
}

const TableListAnswerSchema = z.object({
  type: z.literal("table-list"),
  data: z.array(z.object({ schemaName: z.string(), tableName: z.string() }))
});

const ColumnsForTablesAnswerSchema = z.object({
  type: z.literal("columns-for-tables"),
  data: z.array(z.object({ schemaName: z.string(), tableName: z.string(), name: z.string(), type: z.string() }))
});

export const encodeFrame = (payload: string): Buffer => {
  const body = Buffer.from(payload, "utf8");
  const frame = Buffer.alloc(FRAME_HEADER_BYTES + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, FRAME_HEADER_BYTES);
  return frame;
};

// Splits a byte stream into frames: a 4-byte big-endian length, then that many bytes. A frame is joined once,
// when all of it has arrived, so a large result costs one copy rather than one per chunk.
export const createFrameDecoder = (maxFrameBytes: number) => {
  let chunks: Buffer[] = [];
  let total = 0;
  let frameLength = -1;

  return (chunk: Buffer): Buffer[] => {
    chunks.push(chunk);
    total += chunk.length;
    const frames: Buffer[] = [];
    for (;;) {
      if (frameLength < 0) {
        if (total < FRAME_HEADER_BYTES) return frames;
        const head = chunks[0].length >= FRAME_HEADER_BYTES ? chunks[0] : Buffer.concat(chunks, total);
        frameLength = head.readUInt32BE(0);
        if (frameLength > maxFrameBytes) {
          throw new Error(`The gateway sent a ${frameLength}-byte message, more than the ${maxFrameBytes} allowed`);
        }
      }
      if (total < FRAME_HEADER_BYTES + frameLength) return frames;
      const joined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
      frames.push(Buffer.from(joined.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + frameLength)));
      const rest = joined.subarray(FRAME_HEADER_BYTES + frameLength);
      chunks = rest.length > 0 ? [rest] : [];
      total = rest.length;
      frameLength = -1;
    }
  };
};

type TFrameMessage = Record<string, unknown>;

const METADATA_ANSWER_TYPES = new Set<unknown>([
  "table-list",
  "columns-for-tables",
  DataExplorerServerMessageType.Error
]);

// The gateway writes `type` first, so it is read from a frame's first bytes rather than by parsing a result
// that can be 64 MB. Undefined means the frame is laid out some other way and has to be parsed.
const FRAME_TYPE_PATTERN = /^\{"type":"([^"\\]{1,48})"/;
const peekFrameType = (frame: Buffer) => FRAME_TYPE_PATTERN.exec(frame.toString("latin1", 0, 64))?.[1];

const parseJsonObject = (text: string): TFrameMessage | null => {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as TFrameMessage) : null;
  } catch {
    return null;
  }
};

const readMetadataAnswer = <T>(answer: TFrameMessage, schema: z.ZodType<{ data: T }>): T => {
  if (answer.type === DataExplorerServerMessageType.Error) {
    throw new Error(typeof answer.error === "string" ? answer.error : "The gateway couldn't read the database");
  }
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw new Error(`The gateway sent an unexpected "${String(answer.type)}" answer`);
  return parsed.data.data;
};

/**
 * Runs a browser session on the gateway, which connects to the resource through its own proxy and speaks the
 * browser's message protocol itself. The platform only relays: each browser message goes to the gateway as one
 * frame, and each frame from the gateway goes to the browser as one message, so no database driver runs here.
 *
 * The first frame tells the gateway which account this is. The session is ready once the gateway says so; if
 * it closes the tunnel first, its last output line is why.
 *
 * A data explorer session (`dialectName` set) writes SQL with the organization's AI model here, as when the
 * platform runs the session: the relay answers the browser's AI requests itself and reads the tables and columns
 * the model needs from the gateway.
 */
export const handleGatewayWebAccessSession = async (
  ctx: TSessionContext,
  { accountType, dialectName }: { accountType: string; dialectName?: string }
): Promise<TSessionHandlerResult> => {
  const { socket, relayPort, resourceName, sessionId, sendSessionEnd, isNearSessionExpiry, onCleanup } = ctx;

  const aiQueryAssistAccess = dialectName
    ? await ctx.getAiAccess().catch((err) => {
        logger.warn(err, `Failed to read the org AI model [sessionId=${sessionId}]`);
        return OrgAiAccess.NoModel;
      })
    : null;

  const tunnel = new net.Socket();
  let closedHere = false;
  let ready = false;
  let endedByGateway = false;

  const forwardToBrowser = (message: string) => {
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > WS_HIGH_WATER_MARK) tunnel.pause();
    socket.send(message, (err) => {
      if (err) {
        logger.debug(err, `Failed to relay a gateway message to the browser [sessionId=${sessionId}]`);
        return;
      }
      if (tunnel.isPaused() && socket.bufferedAmount <= WS_HIGH_WATER_MARK) tunnel.resume();
    });
  };

  const forwardToGateway = (payload: string) => {
    if (closedHere || !tunnel.writable) return;
    tunnel.write(encodeFrame(payload));
    if (tunnel.writableLength > MAX_PENDING_GATEWAY_BYTES) {
      logger.warn(
        `The gateway stopped reading a web access session's messages, so it is ending [sessionId=${sessionId}]`
      );
      // Not teardown(): the session is lost, and the close handler tells the browser so
      tunnel.destroy();
    }
  };

  // What the platform asked the gateway, by id. An entry is null once nothing waits for its answer, which is
  // still the platform's and is dropped rather than relayed.
  const metadataRequests = new Map<
    string,
    {
      resolve: (answer: TFrameMessage) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    } | null
  >();

  const requestMetadata = (request: TFrameMessage) =>
    new Promise<TFrameMessage>((resolve, reject) => {
      if (closedHere) {
        reject(new Error("The session has ended"));
        return;
      }
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        metadataRequests.set(id, null);
        reject(new Error("The gateway didn't answer in time"));
      }, GATEWAY_METADATA_TIMEOUT_MS);
      metadataRequests.set(id, { resolve, reject, timer });
      forwardToGateway(JSON.stringify({ ...request, id }));
    });

  const sqlGenerator =
    dialectName && aiQueryAssistAccess
      ? createSqlGenerator({
          dialectName,
          sessionId,
          isAvailable: aiQueryAssistAccess === OrgAiAccess.Allowed,
          fetchTableList: async (schema, limit): Promise<TTableRef[]> =>
            readMetadataAnswer(
              await requestMetadata({ type: GatewayMetadataRequestType.GetTableList, schema, limit }),
              TableListAnswerSchema
            ),
          fetchColumnsForTables: async (tables, limit): Promise<TSchemaColumn[]> =>
            readMetadataAnswer(
              await requestMetadata({ type: GatewayMetadataRequestType.GetColumnsForTables, tables, limit }),
              ColumnsForTablesAnswerSchema
            ),
          reserveAiGeneration: ctx.reserveAiGeneration,
          generateStructuredOutput: ctx.generateStructuredOutput,
          sendResponse: (msg) => forwardToBrowser(JSON.stringify(msg))
        })
      : null;

  const stopAi = () => {
    sqlGenerator?.abortAll();
    for (const request of metadataRequests.values()) {
      if (request) {
        clearTimeout(request.timer);
        request.reject(new Error("The session has ended"));
      }
    }
    metadataRequests.clear();
  };

  const teardown = () => {
    stopAi();
    if (closedHere) return;
    closedHere = true;
    tunnel.destroy();
  };

  // Answers for the platform's own requests, which the browser never sees
  const takeMetadataAnswer = (message: TFrameMessage | null) => {
    const id = message?.id;
    if (!message || typeof id !== "string" || !metadataRequests.has(id)) return false;
    const request = metadataRequests.get(id);
    metadataRequests.delete(id);
    if (request) {
      clearTimeout(request.timer);
      request.resolve(message);
    }
    return true;
  };

  const handleBrowserMessage = (text: string) => {
    if (sqlGenerator) {
      const message = parseJsonObject(text);
      if (
        message?.type === DataExplorerClientMessageType.GenerateSql ||
        message?.type === DataExplorerClientMessageType.CancelGenerateSql
      ) {
        const request = DataExplorerClientMessageSchema.safeParse(message);
        if (request.success && request.data.type === DataExplorerClientMessageType.GenerateSql) {
          sqlGenerator.generate(request.data);
        } else if (request.success && request.data.type === DataExplorerClientMessageType.CancelGenerateSql) {
          sqlGenerator.cancel(request.data.id);
        }
        return;
      }
      if (
        message?.type === GatewayMetadataRequestType.GetTableList ||
        message?.type === GatewayMetadataRequestType.GetColumnsForTables
      ) {
        return;
      }
    }
    forwardToGateway(text);
  };

  return new Promise<TSessionHandlerResult>((resolve, reject) => {
    const decode = createFrameDecoder(MAX_GATEWAY_FRAME_BYTES);
    let setupFailure = "The gateway closed the session before it was ready";
    let settled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const settleWithError = (err: Error) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      teardown();
      reject(err);
    };

    const connectTimer = setTimeout(
      () => settleWithError(new Error("Timed out connecting to the gateway")),
      GATEWAY_CONNECT_TIMEOUT_MS
    );
    const readyTimer = setTimeout(
      () => settleWithError(new Error("Timed out waiting for the gateway to start the session")),
      GATEWAY_READY_TIMEOUT_MS
    );
    timers.push(connectTimer, readyTimer);

    tunnel.on("data", (chunk: Buffer) => {
      let frames: Buffer[];
      try {
        frames = decode(chunk);
      } catch (err) {
        logger.error(err, `Invalid frame from the gateway [sessionId=${sessionId}]`);
        // Not teardown(): the session is lost, and the close handler tells the browser so
        tunnel.destroy();
        return;
      }
      for (const frame of frames) {
        const text = frame.toString("utf8");
        const peekedType = peekFrameType(frame);
        // Only what the relay acts on is parsed: the small frames before the session is ready, and answers
        // while the platform waits for one
        const message =
          peekedType === undefined || !ready || (metadataRequests.size > 0 && METADATA_ANSWER_TYPES.has(peekedType))
            ? parseJsonObject(text)
            : null;
        const type = message ? message.type : peekedType;
        if (takeMetadataAnswer(message)) continue;
        if (!ready && message && type === TerminalServerMessageType.Ready) {
          ready = true;
          settled = true;
          clearTimeout(readyTimer);
          forwardToBrowser(
            aiQueryAssistAccess
              ? JSON.stringify({
                  ...message,
                  aiQueryAssist: aiQueryAssistAccess === OrgAiAccess.Allowed,
                  aiQueryAssistAccess
                })
              : text
          );
          resolve({ cleanup: async () => teardown() });
        } else {
          if (type === TerminalServerMessageType.SessionEnd) endedByGateway = true;
          if (!ready && type === TerminalServerMessageType.Output && typeof message?.data === "string") {
            setupFailure = message.data.trim() || setupFailure;
          }
          forwardToBrowser(text);
        }
      }
    });

    tunnel.once("connect", () => {
      clearTimeout(connectTimer);
      ctx.releaseEarlyBuffer();
      forwardToGateway(JSON.stringify({ resourceName, accountType }));
      // What the browser sent while the session was being set up, in order, before anything newer
      for (const msg of ctx.earlyMessages) {
        if (!msg.isBinary) handleBrowserMessage(msg.data.toString("utf8"));
      }
      socket.on("message", (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        if (!isBinary) handleBrowserMessage(rawBufferToString(raw));
      });
    });

    tunnel.on("error", (err) => {
      logger.debug(err, `Gateway web access tunnel error [sessionId=${sessionId}]`);
    });

    tunnel.on("close", () => {
      stopAi();
      const platformClosedIt = closedHere;
      closedHere = true;
      if (!ready) {
        settleWithError(new Error(setupFailure));
        return;
      }
      // The platform ends its own sessions (expiry, idle, termination) and says why itself
      if (platformClosedIt) return;
      if (!endedByGateway) sendSessionEnd(resolveEndReason(isNearSessionExpiry));
      onCleanup();
      socket.close();
    });

    tunnel.connect(relayPort, "127.0.0.1");
  });
};
