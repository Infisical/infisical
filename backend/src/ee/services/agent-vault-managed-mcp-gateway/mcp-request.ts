import http from "node:http";

import { TMcpCallContext } from "./exchange";
import { jsonRpcErrorBody, sseMessageEvent, TInboundMcp, TMcpEra } from "./jsonrpc";
import { TManagedMcpRefusalReason } from "./metrics";
import { MCP_LIMITS } from "./protection";
import { MCP_TEXT } from "./texts";

// What the request's one log line says. Never the bearer, arguments, results or anything an upstream sent.
export type TMcpRequestLog = {
  method?: string;
  tool?: string;
  service?: string;
  decision: string;
  status: number;
  reason?: string;
  refusal: TManagedMcpRefusalReason;
};

// One inbound request, authenticated and parsed.
export type TMcpRequest = {
  call: TMcpCallContext | null;
  msg: TInboundMcp;
  era: TMcpEra;
  version: string;
  acceptsSse: boolean;
  // Infisical refused the session's org or user (the free limit or a block): every message gets this message.
  refusal: string | null;
  resource: string;
  log: TMcpRequestLog;
};

// Reply bytes written on this pod that haven't left for their apps yet.
let unsentReplyBytes = 0;

// Whether this pod can hold another reply of this many bytes for an app that is slow to read it.
export const hasRoomForReply = (bytes: number) => unsentReplyBytes + bytes <= MCP_LIMITS.podUnsentReplyBytes;

// The reply to one request, written straight to the socket: every reply is the gateway's own, and a tool call's may
// turn into an event stream part way.
export class McpResponse {
  private streaming = false;

  private ended = false;

  private sent: Promise<void> | null = null;

  constructor(private readonly raw: http.ServerResponse) {}

  // Settles once the reply has left for the app or its connection has closed, which is when the call's slots are freed:
  // an app that doesn't read its replies would otherwise start call after call while they pile up here.
  whenSent() {
    return this.sent ?? Promise.resolve();
  }

  private trackUnsent(bytes: number) {
    if (this.raw.writableFinished || this.raw.destroyed) return;
    unsentReplyBytes += bytes;
    this.sent = new Promise<void>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => this.raw.destroy(), MCP_LIMITS.replyWriteTimeoutMs);
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsentReplyBytes -= bytes;
        resolve();
      };
      this.raw.once("finish", settle);
      this.raw.once("close", settle);
    });
  }

  // Bytes written to the app that it hasn't taken off the connection yet.
  get backlogBytes() {
    return this.raw.writableLength;
  }

  get isStreaming() {
    return this.streaming;
  }

  get isEnded() {
    return this.ended || this.raw.destroyed;
  }

  json(status: number, body: string, headers: Record<string, string> = {}) {
    if (this.isEnded) return;
    this.ended = true;
    if (this.streaming) {
      this.raw.end(sseMessageEvent(body));
      this.trackUnsent(Buffer.byteLength(body));
      return;
    }
    this.raw.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "content-length": String(Buffer.byteLength(body)),
      ...headers
    });
    this.raw.end(body);
    this.trackUnsent(Buffer.byteLength(body));
  }

  empty(status: number) {
    if (this.isEnded) return;
    this.ended = true;
    this.raw.writeHead(status, { "content-length": "0" });
    this.raw.end();
  }

  error(status: number, id: string | null, code: number, message: string, headers: Record<string, string> = {}) {
    this.json(status, jsonRpcErrorBody(id, code, message), headers);
  }

  busy() {
    this.error(503, null, -32603, MCP_TEXT.busy, { "retry-after": "5" });
  }

  private startStream() {
    if (this.streaming) return;
    this.streaming = true;
    this.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-accel-buffering": "no"
    });
  }

  event(message: string) {
    if (this.isEnded) return;
    this.startStream();
    this.raw.write(sseMessageEvent(message));
  }

  // A keepalive, so a load balancer's idle timeout doesn't cut a long call; starts the stream like a progress note.
  comment() {
    if (this.isEnded) return;
    this.startStream();
    this.raw.write(":\n\n");
  }
}

export const KEEPALIVE_MS = MCP_LIMITS.keepAliveMs;
