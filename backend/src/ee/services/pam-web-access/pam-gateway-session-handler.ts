import net from "node:net";

import { logger } from "@app/lib/logger";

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

const parseFrame = (frame: Buffer): { type?: unknown; data?: unknown } | null => {
  try {
    const parsed = JSON.parse(frame.toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as { type?: unknown; data?: unknown }) : null;
  } catch {
    return null;
  }
};

/**
 * Runs a browser session on the gateway, which connects to the resource through its own proxy and speaks the
 * browser's message protocol itself. The platform only relays: each browser message goes to the gateway as one
 * frame, and each frame from the gateway goes to the browser as one message, so no database driver runs here.
 *
 * The first frame tells the gateway which account this is. The session is ready once the gateway says so; if
 * it closes the tunnel first, its last output line is why.
 */
export const handleGatewayWebAccessSession = async (
  ctx: TSessionContext,
  { accountType }: { accountType: string }
): Promise<TSessionHandlerResult> => {
  const { socket, relayPort, resourceName, sessionId, sendSessionEnd, isNearSessionExpiry, onCleanup } = ctx;

  const tunnel = new net.Socket();
  let closedHere = false;
  let ready = false;
  let endedByGateway = false;

  const teardown = () => {
    if (closedHere) return;
    closedHere = true;
    tunnel.destroy();
  };

  const forwardToBrowser = (frame: Buffer) => {
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > WS_HIGH_WATER_MARK) tunnel.pause();
    socket.send(frame.toString("utf8"), (err) => {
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
        const message = parseFrame(frame);
        if (!ready && message?.type === TerminalServerMessageType.Ready) {
          ready = true;
          settled = true;
          clearTimeout(readyTimer);
          forwardToBrowser(frame);
          resolve({ cleanup: async () => teardown() });
        } else {
          if (message?.type === TerminalServerMessageType.SessionEnd) endedByGateway = true;
          if (!ready && message?.type === TerminalServerMessageType.Output && typeof message.data === "string") {
            setupFailure = message.data.trim() || setupFailure;
          }
          forwardToBrowser(frame);
        }
      }
    });

    tunnel.once("connect", () => {
      clearTimeout(connectTimer);
      ctx.releaseEarlyBuffer();
      forwardToGateway(JSON.stringify({ resourceName, accountType }));
      // What the browser sent while the session was being set up, in order, before anything newer
      for (const msg of ctx.earlyMessages) {
        if (!msg.isBinary) forwardToGateway(msg.data.toString("utf8"));
      }
      socket.on("message", (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        if (!isBinary) forwardToGateway(rawBufferToString(raw));
      });
    });

    tunnel.on("error", (err) => {
      logger.debug(err, `Gateway web access tunnel error [sessionId=${sessionId}]`);
    });

    tunnel.on("close", () => {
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
