import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { TResolvedService } from "../../../agent-vault-proxy/agent-vault-proxy-types";
import { AgentVaultCredentialType } from "../../../agent-vault/agent-vault-enums";
import { DECISION, recordSessionLogRow, toHookSession } from "../../exchange";
import { askMcpHook, cleanHookText, MCP_HOOK_FAILED_CONNECTION_MESSAGE, TMcpHookRefusal } from "../../hooks";
import { jsonRpcResultBody, toolErrorResult } from "../../jsonrpc";
import { KEEPALIVE_MS, McpResponse, TMcpRequest } from "../../mcp-request";
import { recordManagedMcpCallsInFlight, TManagedMcpRefusalReason } from "../../metrics";
import { MCP_LIMITS, TMcpCallSlots, TMcpRateWindows } from "../../protection";
import { TManagedSessionLogRow } from "../../session-logs";
import { MCP_TEXT, POLICY_TEXT } from "../../texts";
import { checkPostgresHost, TPostgresAddress } from "./postgres-connect";
import { runPostgresQuery, TPostgresRunLimits, TPostgresRunOutcome } from "./postgres-run";
import {
  errorLogSummary,
  loggedStatement,
  parsePostgresArguments,
  postgresRowsResult,
  rowsLogSummary
} from "./postgres-tool";

const MAX_SQL_ERROR_BYTES = 1024;

export type TPostgresCallLimits = TPostgresRunLimits & { dbCallTimeoutMs: number };

export type TPostgresCallDeps = {
  callSlots: Pick<TMcpCallSlots, "runInDbSlot">;
  rateWindows: Pick<TMcpRateWindows, "destination">;
  usage: { recordToolCall: (orgId: string) => void };
  // Tests shorten the deadline; nothing else sets it.
  dbLimits?: Partial<TPostgresCallLimits>;
};

// One host, one rate window, however the service writes it.
const normalizedHost = (host: string) => {
  const lower = host.toLowerCase().replace(/\.+$/, "");
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
};

const hookHostOf = (url: string) => {
  try {
    return normalizedHost(new URL(url).hostname);
  } catch {
    return "";
  }
};

class CallAbortedError extends Error {
  constructor() {
    super("the call ended");
    this.name = "CallAbortedError";
  }
}

// Rejects once the signal aborts, so a step that doesn't watch it (a DNS lookup of Infisical's own hosts) can't hold
// the call past its deadline.
const untilAborted = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new CallAbortedError());
      return;
    }
    const onAbort = () => reject(new CallAbortedError());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });

type TReply =
  | { kind: "result"; result: string; decision: string; refusal?: TManagedMcpRefusalReason }
  | { kind: "tool-error"; text: string; decision: string; refusal?: TManagedMcpRefusalReason }
  | { kind: "client-left" };

/**
 * One call to a PostgreSQL or CockroachDB service's query tool, after the gateway's shared checks and with the call's
 * slots already claimed. In order: the statement, the host check (pinned to the address it passed), the hook about
 * the connection, the destination's rate window, a database slot on this pod, then the query on its own connection.
 * Everything runs under one deadline, and the reply is written whatever pg does, so the caller always frees its slots.
 */
export const callPostgresTool = async (
  deps: TPostgresCallDeps,
  req: TMcpRequest,
  res: McpResponse,
  svc: TResolvedService,
  rawArguments: string | undefined
) => {
  const call = req.call!;
  const native = svc.native!;
  const { rootOrgId } = call.gateway;
  const limits: TPostgresCallLimits = { ...MCP_LIMITS, ...deps.dbLimits };
  const startedAt = new Date();
  const logIds = `[orgId=${call.gateway.orgId}] [projectId=${call.gateway.projectId}] [mcpGatewayId=${call.gateway.id}] [serviceId=${svc.id}]`;
  const deadline = AbortSignal.any([call.signal, AbortSignal.timeout(limits.dbCallTimeoutMs)]);

  const parsed = parsePostgresArguments(rawArguments);
  const logged = "sql" in parsed ? loggedStatement(parsed.sql) : { statement: "", truncated: false };
  let hookLogEntry: TManagedSessionLogRow["hook"];

  const writeRow = (decision: string, detail: { result?: string; note?: string }) => {
    call.log.upstreamRequests += 1;
    if (decision === DECISION.blocked || decision === DECISION.error) call.log.upstreamRefused += 1;
    recordSessionLogRow(call, {
      ts: startedAt.toISOString(),
      method: svc.type.toUpperCase(),
      host: native.host,
      port: String(native.port),
      path: "",
      status: 0,
      decision,
      service: svc.name,
      accessBundle: svc.accessBundleName,
      serviceType: svc.type,
      native: {
        statement: logged.statement,
        ...detail,
        ...(logged.truncated ? { truncated: true } : {})
      },
      ...(hookLogEntry ? { hook: hookLogEntry } : {})
    });
  };

  const fromOutcome = (outcome: TPostgresRunOutcome, address: TPostgresAddress): TReply => {
    switch (outcome.kind) {
      case "rows":
        writeRow(DECISION.brokered, { result: rowsLogSummary(outcome.result) });
        return { kind: "result", result: postgresRowsResult(outcome.result), decision: DECISION.brokered };
      case "sql-error": {
        const message = cleanHookText(outcome.message, MAX_SQL_ERROR_BYTES);
        writeRow(DECISION.brokered, { result: errorLogSummary(message, outcome.code) });
        return { kind: "tool-error", text: MCP_TEXT.databaseError(message, outcome.code), decision: DECISION.brokered };
      }
      case "login-rejected":
        logger.warn(`agentVaultManagedMcp: the database rejected the service's credential ${logIds}`);
        writeRow(DECISION.blocked, { note: "The database rejected the service's credential" });
        return { kind: "tool-error", text: POLICY_TEXT.staticCredentialRejected(svc), decision: DECISION.blocked };
      case "connect-failed":
        logger.warn(
          `agentVaultManagedMcp: couldn't connect to a database [address=${address.connectHost}] ${logIds} [errorClass=${outcome.errorClass}]`
        );
        writeRow(DECISION.error, { note: "The MCP gateway couldn't connect to the database" });
        return {
          kind: "tool-error",
          text: MCP_TEXT.databaseUnreachable(svc),
          decision: DECISION.error,
          refusal: "upstream-unreachable"
        };
      case "cut": {
        const text = {
          budget: MCP_TEXT.databaseRowTooLarge(svc),
          copy: MCP_TEXT.databaseCopyUnsupported,
          protocol: MCP_TEXT.databaseOutcomeUnknown(svc),
          lost: MCP_TEXT.databaseOutcomeUnknown(svc)
        }[outcome.cut];
        logger.warn(
          `agentVaultManagedMcp: a database connection was cut during a query ${logIds} [cut=${outcome.cut}]`
        );
        writeRow(DECISION.error, {
          note: `The connection was cut before the database confirmed the result (${outcome.cut})`
        });
        return {
          kind: "tool-error",
          text,
          decision: DECISION.error,
          refusal: outcome.cut === "lost" ? "upstream-unreachable" : "upstream-protocol"
        };
      }
      default:
        break;
    }
    if (call.signal.aborted) {
      writeRow(DECISION.error, { note: "The app left before the database answered" });
      return { kind: "client-left" };
    }
    writeRow(DECISION.error, { note: `The query didn't finish within ${limits.dbCallTimeoutMs / 1000} seconds` });
    return {
      kind: "tool-error",
      text: outcome.sent
        ? MCP_TEXT.databaseTimedOut(svc, limits.dbCallTimeoutMs / 1000)
        : MCP_TEXT.databaseUnreachable(svc),
      decision: DECISION.error,
      refusal: "upstream-unreachable"
    };
  };

  const run = async (): Promise<TReply> => {
    if ("refusal" in parsed) {
      writeRow(DECISION.blocked, { note: parsed.refusal });
      return { kind: "tool-error", text: parsed.refusal, decision: DECISION.blocked };
    }
    const { credential } = svc;
    if (credential.type !== AgentVaultCredentialType.Basic || !credential.username || !native.database) {
      logger.warn(`agentVaultManagedMcp: a database service has no username or database to connect with ${logIds}`);
      writeRow(DECISION.error, { note: "The service has no username or database to connect with" });
      return { kind: "tool-error", text: MCP_TEXT.databaseUnreachable(svc), decision: DECISION.error };
    }

    const resolve = call.deps.dns.resolverFor(rootOrgId);
    let address: TPostgresAddress;
    try {
      address = await untilAborted(
        checkPostgresHost(native.host, native.port, { resolve, reservedIpsMaxAgeMs: MCP_LIMITS.reservedIpsMaxAgeMs }),
        deadline
      );
    } catch (error) {
      if (error instanceof CallAbortedError)
        return fromOutcome(
          { loggedIn: false, kind: "aborted", sent: false },
          {
            connectHost: native.host,
            hostname: native.host
          }
        );
      // Every refusal of the address itself is a BadRequestError; a name that doesn't resolve is the database being
      // unreachable, not private.
      const unresolved =
        !(error instanceof BadRequestError) || error.message === "Could not resolve hostname to any IP address";
      if (unresolved) {
        logger.warn(
          `agentVaultManagedMcp: couldn't resolve a database's host ${logIds} [error=${(error as Error)?.name}]`
        );
        writeRow(DECISION.error, { note: "The MCP gateway couldn't resolve the database's host" });
        return {
          kind: "tool-error",
          text: MCP_TEXT.databaseUnreachable(svc),
          decision: DECISION.error,
          refusal: "upstream-unreachable"
        };
      }
      writeRow(DECISION.blocked, { note: "The database's host is a private or internal address" });
      return { kind: "tool-error", text: MCP_TEXT.databasePrivateHost(svc), decision: DECISION.blocked };
    }

    if (svc.hook) {
      const hookHost = hookHostOf(svc.hook.url);
      const decision =
        hookHost && !(await deps.rateWindows.destination(rootOrgId, hookHost))
          ? null
          : await askMcpHook({
              hook: svc.hook,
              payload: {
                proxyId: call.gateway.id,
                session: toHookSession(call.auth),
                service: {
                  id: svc.id,
                  name: svc.name,
                  type: svc.type,
                  accessBundleId: svc.accessBundleId,
                  accessBundleName: svc.accessBundleName
                },
                connection: { host: native.host, port: native.port, database: native.database }
              },
              signal: deadline,
              orgId: rootOrgId,
              resolve
            });
      // A hook that can't be asked fails closed, as one that doesn't answer does.
      let refusal: TMcpHookRefusal | null = null;
      if (decision === null) {
        refusal = { code: "hook-failed", message: MCP_HOOK_FAILED_CONNECTION_MESSAGE, decision: "error" };
      } else if (!decision.allowed) {
        refusal = decision.refusal;
      }
      if (decision) call.log.hook = decision.logFields;
      if (refusal) {
        if (decision && !decision.allowed) hookLogEntry = decision.sessionLogHook;
        writeRow(refusal.decision, { note: refusal.message });
        return { kind: "tool-error", text: refusal.message, decision: refusal.decision };
      }
    }

    if (!(await deps.rateWindows.destination(rootOrgId, normalizedHost(native.host)))) {
      writeRow(DECISION.error, { note: "Too many requests to this host" });
      return { kind: "tool-error", text: MCP_TEXT.rateLimited, decision: DECISION.error, refusal: "rate-limited" };
    }
    if (deadline.aborted) return fromOutcome({ loggedIn: false, kind: "aborted", sent: false }, address);

    const slot = await deps.callSlots.runInDbSlot(rootOrgId, async () => {
      recordManagedMcpCallsInFlight(1);
      try {
        return await runPostgresQuery(
          {
            ...address,
            port: native.port,
            database: native.database!,
            user: credential.username,
            password: credential.password,
            tls: native.tls
          },
          parsed.sql,
          {
            signal: deadline,
            limits,
            // Billed once a query logged in, whatever came of it, as an MCP call is once the server ran it.
            onLoggedIn: () => deps.usage.recordToolCall(rootOrgId)
          }
        );
      } finally {
        recordManagedMcpCallsInFlight(-1);
      }
    });
    if (!slot) {
      writeRow(DECISION.error, { note: "The MCP gateway is busy" });
      return { kind: "tool-error", text: MCP_TEXT.databaseBusy, decision: DECISION.error, refusal: "busy" };
    }
    return fromOutcome(slot.value, address);
  };

  const keepAlive = req.acceptsSse ? setInterval(() => res.comment(), KEEPALIVE_MS) : null;
  try {
    const reply = await run();
    if (reply.kind === "client-left") {
      req.log.decision = DECISION.error;
      req.log.reason = "the client left before the reply";
      return;
    }
    req.log.decision = reply.decision;
    if (reply.refusal) req.log.refusal = reply.refusal;
    res.json(200, jsonRpcResultBody(req.msg.id, reply.kind === "result" ? reply.result : toolErrorResult(reply.text)));
  } finally {
    if (keepAlive) clearInterval(keepAlive);
  }
};
