import { ChildProcess, fork, ForkOptions } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import { logger } from "@app/lib/logger";

import type { TMcpMaskChildMessage, TMcpMaskJobMessage, TMcpMaskKind } from "./mcp-mask-ipc";
import {
  recordMcpMaskChildRestart,
  recordMcpMaskDuration,
  recordMcpMaskJob,
  recordMcpMaskQueueDepth,
  recordMcpMaskQueueWait,
  TMcpMaskMetricOutcome
} from "./mcp-mask-metrics";
import type { TMcpMaskingRules, TMcpMaskOutcome } from "./mcp-masker";
import { MCP_MASK_POOL_LIMITS, MCP_MASKING_WITHHELD_REASONS } from "./mcp-masking-constants";

export type TMcpMaskPoolLimits = { -readonly [K in keyof typeof MCP_MASK_POOL_LIMITS]: number };

export type TMcpMaskJob = {
  rootOrgId: string;
  // Names the rules, so the child compiles each set once. Any string that changes when the rules do.
  rulesKey: string;
  rules: TMcpMaskingRules;
  kind: TMcpMaskKind;
  data: string;
  signal?: AbortSignal;
};

// chargedMs is what the org's masking budget is charged: the child's own time, or a multiple of the limit for a job
// that had to be killed.
export type TMcpMaskResult = { outcome: TMcpMaskOutcome; chargedMs: number };

export type TMcpMaskPool = {
  // Never rejects: anything that goes wrong withholds the reply.
  mask(job: TMcpMaskJob): Promise<TMcpMaskResult>;
  // Whether a reply for this org could be queued now. Asked before the upstream call, so a full queue answers busy
  // before the server runs anything.
  hasRoom(rootOrgId: string): boolean;
  // Ends the child and withholds whatever is waiting. Resolves once the child has exited.
  close(): Promise<void>;
};

type TChild = {
  proc: ChildProcess;
  ready: boolean;
  gone: boolean;
  startTimer: NodeJS.Timeout;
  stderrTail: string;
  exited: Promise<void>;
};

type TQueuedJob = {
  rootOrgId: string;
  message: TMcpMaskJobMessage;
  bytes: number;
  limitMs: number;
  enqueuedAt: number;
  waitTimer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (result: TMcpMaskResult) => void;
};

type TRunningJob = { job: TQueuedJob; child: TChild; sentAt: number; timer: NodeJS.Timeout };

const MIB = 1024 * 1024;

const withheld = (reason: string): TMcpMaskOutcome => ({ withheld: true, reason });

const isOutcome = (value: unknown): value is TMcpMaskOutcome => {
  if (!value || typeof value !== "object") return false;
  const outcome = value as { withheld?: unknown; reason?: unknown; masked?: unknown; body?: unknown };
  if (outcome.withheld === true) return typeof outcome.reason === "string";
  return typeof outcome.masked === "boolean" && typeof outcome.body === "string";
};

// Built in dist as .mjs beside this file (a second tsdown entry); the .ts source in dev and under vitest. Found by
// looking rather than from __filename, which the e2e environment's module runner doesn't define.
const defaultChildPath = () => {
  const built = path.join(__dirname, "mcp-mask-child.mjs");
  return existsSync(built) ? built : path.join(__dirname, "mcp-mask-child.ts");
};

// The child gets none of the API's environment: it holds no secret and must not be able to read one. Nothing of the
// parent's execArgv either, so a debugger port or a preload isn't inherited.
export const mcpMaskChildForkOptions = (childPath: string, limits: TMcpMaskPoolLimits): ForkOptions => {
  const env: NodeJS.ProcessEnv = {};
  const execArgv = [`--max-old-space-size=${limits.childMaxOldSpaceMb}`];
  // The FIPS image turns FIPS on through NODE_OPTIONS, which the child doesn't get, so it is passed on here with the
  // two variables OpenSSL needs to find its provider.
  if (crypto.getFips() === 1) {
    for (const name of ["OPENSSL_CONF", "OPENSSL_MODULES"]) {
      if (process.env[name]) env[name] = process.env[name];
    }
    execArgv.push("--force-fips");
  }
  if (childPath.endsWith(".ts")) execArgv.push("--import", "tsx");
  return { env, execArgv, serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"] };
};

// One long-lived child process per API pod masks every reply, one at a time. Native RE2 can't be interrupted, and a
// pattern can pass the complexity cap and still take seconds over a large reply, so a job past its time limit is ended
// by killing the child. One child, not a pool of them and not one per reply: pods have two cores, and starting a
// process blocks the API's event loop for longer the more memory the API holds.
export const mcpMaskPoolFactory = (
  options: { childPath?: string; limits?: Partial<TMcpMaskPoolLimits> } = {}
): TMcpMaskPool => {
  const limits: TMcpMaskPoolLimits = { ...MCP_MASK_POOL_LIMITS, ...options.limits };
  const childPath = options.childPath ?? defaultChildPath();

  // Insertion order is the serving order: an org served goes to the back, so one org's backlog can't starve another.
  const queues = new Map<string, TQueuedJob[]>();
  const pendingByOrg = new Map<string, number>();
  let pending = 0;
  let nextJobId = 0;
  let current: TChild | null = null;
  let running: TRunningJob | null = null;
  let failedStarts: number[] = [];
  let unavailableUntil = 0;
  let closed = false;

  const isUnavailable = () => Date.now() < unavailableUntil;

  const settle = (job: TQueuedJob, result: TMcpMaskResult, metric: TMcpMaskMetricOutcome) => {
    clearTimeout(job.waitTimer);
    if (job.signal && job.onAbort) job.signal.removeEventListener("abort", job.onAbort);
    pending -= 1;
    const orgPending = (pendingByOrg.get(job.rootOrgId) ?? 1) - 1;
    if (orgPending > 0) pendingByOrg.set(job.rootOrgId, orgPending);
    else pendingByOrg.delete(job.rootOrgId);
    recordMcpMaskQueueDepth(-1);
    recordMcpMaskJob(metric);
    job.resolve(result);
  };

  const takeFromQueue = (job: TQueuedJob) => {
    const queue = queues.get(job.rootOrgId);
    const index = queue ? queue.indexOf(job) : -1;
    if (!queue || index < 0) return false;
    queue.splice(index, 1);
    if (queue.length === 0) queues.delete(job.rootOrgId);
    return true;
  };

  const nextJob = () => {
    const first = queues.entries().next();
    if (first.done) return null;
    const [rootOrgId, queue] = first.value;
    const job = queue.shift() as TQueuedJob;
    queues.delete(rootOrgId);
    if (queue.length > 0) queues.set(rootOrgId, queue);
    return job;
  };

  const failQueued = () => {
    for (let job = nextJob(); job; job = nextJob()) {
      settle(job, { outcome: withheld(MCP_MASKING_WITHHELD_REASONS.failed), chargedMs: 0 }, "failed");
    }
  };

  const kill = (child: TChild) => {
    clearTimeout(child.startTimer);
    try {
      child.proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  };

  // Assigned below: these two and the functions before them call each other.
  let pump: () => void = () => {};
  let startChild: () => TChild;

  const onChildGone = (child: TChild, detail: string) => {
    if (child.gone) return;
    // eslint-disable-next-line no-param-reassign
    child.gone = true;
    kill(child);
    if (current !== child) return;
    current = null;

    const interrupted = running?.child === child ? running : null;
    if (interrupted) {
      running = null;
      clearTimeout(interrupted.timer);
      recordMcpMaskChildRestart("crashed");
      logger.warn(
        `agentVaultManagedMcp: the masking process ended while masking a reply, withholding it [rootOrgId=${interrupted.job.rootOrgId}] [bytes=${interrupted.job.bytes}] [${detail}]`
      );
      settle(
        interrupted.job,
        {
          outcome: withheld(MCP_MASKING_WITHHELD_REASONS.failed),
          chargedMs: performance.now() - interrupted.sentAt
        },
        "failed"
      );
      // Started now rather than with the next reply, which would otherwise wait for it.
      if (!closed && !isUnavailable()) current = startChild();
    } else if (!child.ready) {
      recordMcpMaskChildRestart("failed-start");
      const now = Date.now();
      failedStarts = failedStarts.filter((at) => now - at < limits.failedStartWindowMs);
      failedStarts.push(now);
      // Only what the child wrote before it took any reply, so never reply data.
      logger.warn(
        `agentVaultManagedMcp: the masking process failed to start [${detail}] [stderr=${JSON.stringify(child.stderrTail)}]`
      );
      if (failedStarts.length > limits.maxFailedStarts) {
        unavailableUntil = now + limits.unavailableMs;
        failedStarts = [];
        logger.error(
          `agentVaultManagedMcp: the masking process keeps failing to start, withholding masked replies for ${limits.unavailableMs / 1000} seconds`
        );
        failQueued();
      }
    } else {
      recordMcpMaskChildRestart("crashed");
      logger.warn(`agentVaultManagedMcp: the masking process ended while idle [${detail}]`);
    }
    pump();
  };

  const onMessage = (child: TChild, message: TMcpMaskChildMessage | undefined) => {
    // An answer from a child that was replaced, or to a job that is no longer the one running, is never used.
    if (child !== current || !message) return;
    if (message.type === "ready") {
      if (child.ready) return;
      // eslint-disable-next-line no-param-reassign
      child.ready = true;
      clearTimeout(child.startTimer);
      pump();
      return;
    }
    if (message.type !== "result" || !running || running.child !== child || running.job.message.jobId !== message.jobId)
      return;
    const { job, sentAt, timer } = running;
    running = null;
    clearTimeout(timer);
    const elapsedMs =
      typeof message.elapsedMs === "number" && Number.isFinite(message.elapsedMs) && message.elapsedMs >= 0
        ? message.elapsedMs
        : performance.now() - sentAt;
    recordMcpMaskDuration(elapsedMs);
    if (!isOutcome(message.outcome)) {
      settle(job, { outcome: withheld(MCP_MASKING_WITHHELD_REASONS.failed), chargedMs: elapsedMs }, "failed");
    } else {
      let metric: TMcpMaskMetricOutcome = "unchanged";
      if ("withheld" in message.outcome) metric = "withheld";
      else if (message.outcome.masked) metric = "masked";
      settle(job, { outcome: message.outcome, chargedMs: elapsedMs }, metric);
    }
    if (message.replace === true) {
      // Between replies, so none is lost; the next one goes to a new child started now.
      // eslint-disable-next-line no-param-reassign
      child.gone = true;
      current = null;
      kill(child);
      recordMcpMaskChildRestart("over-memory");
      logger.info("agentVaultManagedMcp: the masking process passed its memory limit and was replaced");
      if (!closed && !isUnavailable()) current = startChild();
    }
    pump();
  };

  startChild = () => {
    const proc = fork(childPath, [], mcpMaskChildForkOptions(childPath, limits));
    const child: TChild = {
      proc,
      ready: false,
      gone: false,
      startTimer: setTimeout(() => onChildGone(child, "reason=start-timeout"), limits.startTimeoutMs),
      stderrTail: "",
      exited: new Promise<void>((resolve) => {
        proc.once("exit", () => resolve());
        // A process that never started has no exit event.
        proc.once("error", () => {
          if (proc.pid === undefined) resolve();
        });
      })
    };
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (child.ready) return;
      child.stderrTail = (child.stderrTail + chunk.toString("utf8")).slice(-limits.stderrTailBytes);
    });
    proc.on("message", (message) => onMessage(child, message as TMcpMaskChildMessage));
    proc.once("exit", (code, signal) => onChildGone(child, `exitCode=${code ?? ""} signal=${signal ?? ""}`));
    proc.once("error", (error) => onChildGone(child, `error=${error.name}`));
    // The child must never hold the API open at shutdown; close() ends it, and it exits by itself when the API does.
    proc.unref();
    proc.channel?.unref();
    (proc.stderr as { unref?: () => void } | null)?.unref?.();
    return child;
  };

  const onTimeout = (timedOut: TRunningJob) => {
    if (running !== timedOut) return;
    running = null;
    const { job, child } = timedOut;
    // eslint-disable-next-line no-param-reassign
    child.gone = true;
    if (current === child) current = null;
    kill(child);
    recordMcpMaskChildRestart("too-slow");
    logger.warn(
      `agentVaultManagedMcp: masking a reply took longer than its limit, the masking process was killed and the reply withheld [rootOrgId=${job.rootOrgId}] [bytes=${job.bytes}] [limitMs=${job.limitMs}]`
    );
    settle(
      job,
      {
        outcome: withheld(MCP_MASKING_WITHHELD_REASONS.tooSlow),
        chargedMs: job.limitMs * limits.timeoutChargeMultiplier
      },
      "too-slow"
    );
    if (!closed && !current) current = startChild();
    pump();
  };

  pump = () => {
    if (closed || running || queues.size === 0) return;
    if (isUnavailable()) {
      failQueued();
      return;
    }
    if (!current) {
      current = startChild();
      return;
    }
    if (!current.ready) return;
    const job = nextJob();
    if (!job) return;
    const child = current;
    clearTimeout(job.waitTimer);
    job.waitTimer = undefined;
    const sentAt = performance.now();
    recordMcpMaskQueueWait(sentAt - job.enqueuedAt);
    const sent: TRunningJob = { job, child, sentAt, timer: setTimeout(() => onTimeout(sent), job.limitMs) };
    running = sent;
    try {
      child.proc.send(job.message, (error) => {
        if (error) onChildGone(child, `error=${error.name}`);
      });
    } catch (error) {
      onChildGone(child, `error=${(error as Error)?.name}`);
    }
  };

  const hasRoom = (rootOrgId: string) =>
    !closed &&
    !isUnavailable() &&
    pending < limits.maxQueued &&
    (pendingByOrg.get(rootOrgId) ?? 0) < limits.maxQueuedPerOrg;

  const mask = ({ rootOrgId, rulesKey, rules, kind, data, signal }: TMcpMaskJob): Promise<TMcpMaskResult> => {
    if (closed || isUnavailable() || signal?.aborted) {
      recordMcpMaskJob("failed");
      return Promise.resolve({ outcome: withheld(MCP_MASKING_WITHHELD_REASONS.failed), chargedMs: 0 });
    }
    if (!hasRoom(rootOrgId)) {
      recordMcpMaskJob("busy");
      return Promise.resolve({ outcome: withheld(MCP_MASKING_WITHHELD_REASONS.busy), chargedMs: 0 });
    }
    return new Promise<TMcpMaskResult>((resolve) => {
      nextJobId = (nextJobId + 1) % Number.MAX_SAFE_INTEGER;
      const bytes = Buffer.byteLength(data, "utf8");
      const job: TQueuedJob = {
        rootOrgId,
        message: { type: "mask", jobId: nextJobId, rulesKey, rules, kind, data },
        bytes,
        limitMs: Math.min(limits.maxJobMs, limits.jobBaseMs + Math.ceil((limits.jobMsPerMiB * bytes) / MIB)),
        enqueuedAt: performance.now(),
        signal,
        resolve
      };
      job.waitTimer = setTimeout(() => {
        if (takeFromQueue(job)) {
          settle(job, { outcome: withheld(MCP_MASKING_WITHHELD_REASONS.busy), chargedMs: 0 }, "busy");
        }
      }, limits.maxWaitMs);
      if (signal) {
        // The app is gone. A job the child already has runs to its end, since nothing can interrupt it.
        job.onAbort = () => {
          if (takeFromQueue(job)) {
            settle(job, { outcome: withheld(MCP_MASKING_WITHHELD_REASONS.failed), chargedMs: 0 }, "failed");
          }
        };
        signal.addEventListener("abort", job.onAbort, { once: true });
      }
      pending += 1;
      pendingByOrg.set(rootOrgId, (pendingByOrg.get(rootOrgId) ?? 0) + 1);
      recordMcpMaskQueueDepth(1);
      const queue = queues.get(rootOrgId);
      if (queue) queue.push(job);
      else queues.set(rootOrgId, [job]);
      pump();
    });
  };

  const close = async () => {
    closed = true;
    failQueued();
    if (running) {
      const { job, timer, sentAt } = running;
      running = null;
      clearTimeout(timer);
      settle(
        job,
        { outcome: withheld(MCP_MASKING_WITHHELD_REASONS.failed), chargedMs: performance.now() - sentAt },
        "failed"
      );
    }
    const child = current;
    current = null;
    if (!child) return;
    child.gone = true;
    // Held again, so a process with nothing else left to do still waits here for the child to be gone.
    child.proc.ref();
    kill(child);
    await child.exited;
  };

  return { mask, hasRoom, close };
};
