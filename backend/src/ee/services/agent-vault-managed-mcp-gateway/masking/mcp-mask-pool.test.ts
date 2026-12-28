import crypto from "node:crypto";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { mcpMaskChildForkOptions, mcpMaskPoolFactory, TMcpMaskPool, TMcpMaskPoolLimits } from "./mcp-mask-pool";
import { TMcpMaskingRules, TMcpMaskOutcome } from "./mcp-masker";
import { MCP_MASK_POOL_LIMITS, MCP_MASKING_WITHHELD_REASONS } from "./mcp-masking-constants";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const FAKE_CHILD = path.join(__dirname, "test-children", "fake-mask-child.ts");
const DYING_CHILD = path.join(__dirname, "test-children", "dying-mask-child.ts");

const EMAIL = String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`;
const NO_RULES: TMcpMaskingRules = { patterns: [], jsonKeys: [], cardNumbers: false };

const bodyOf = (outcome: TMcpMaskOutcome) => {
  if ("withheld" in outcome) throw new Error(`withheld: ${outcome.reason}`);
  return outcome.body;
};
const reasonOf = (outcome: TMcpMaskOutcome) => ("withheld" in outcome ? outcome.reason : null);

const pools: TMcpMaskPool[] = [];
const poolOf = (options: { childPath?: string; limits?: Partial<TMcpMaskPoolLimits> } = {}) => {
  const pool = mcpMaskPoolFactory(options);
  pools.push(pool);
  return pool;
};
// Asks the fake child to do what `data` names.
const ask = (pool: TMcpMaskPool, data: string, rootOrgId = "org-a", signal?: AbortSignal) =>
  pool.mask({ rootOrgId, rulesKey: "none", rules: NO_RULES, kind: "body", data, signal });

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
});

describe("the masking child process", () => {
  it("masks a reply and reports the child's own time", async () => {
    const pool = poolOf();
    const rules = { patterns: [EMAIL], jsonKeys: ["password"], cardNumbers: false };
    const body = `{"jsonrpc":"2.0","id":"av-1","result":{"owner":"ada@acme.com","password":"hunter2","n":1}}`;
    const { outcome, chargedMs } = await pool.mask({
      rootOrgId: "org-a",
      rulesKey: "k1",
      rules,
      kind: "body",
      data: body
    });
    expect(outcome).toEqual({
      masked: true,
      body: `{"jsonrpc":"2.0","id":"av-1","result":{"owner":"[MASKED]","password":"[MASKED]","n":1}}`
    });
    expect(chargedMs).toBeGreaterThanOrEqual(0);
    expect(chargedMs).toBeLessThan(1000);

    const event = await pool.mask({ rootOrgId: "org-a", rulesKey: "k1", rules, kind: "event", data: `{"a":"x"}` });
    expect(event.outcome).toEqual({ masked: false, body: `{"a":"x"}` });
  }, 20_000);

  it("keeps half of a surrogate pair intact on the way to the child and back", async () => {
    const pool = poolOf();
    const rules = { patterns: [EMAIL], jsonKeys: [], cardNumbers: false };
    const body = `{"jsonrpc":"2.0","id":1,"result":{"text":"\\udc00 ada@acme.com"}}`;
    const { outcome } = await pool.mask({ rootOrgId: "org-a", rulesKey: "k1", rules, kind: "body", data: body });
    expect(bodyOf(outcome)).toBe(`{"jsonrpc":"2.0","id":1,"result":{"text":"\\udc00 [MASKED]"}}`);
  }, 20_000);

  // The reviewer's probe: these pass the 512 KiB complexity cap and take many seconds over 1.9 MB of a/b.
  it("is killed on patterns that run past the time limit, and the next reply is masked by a new child", async () => {
    const pool = poolOf();
    const slow = {
      patterns: Array.from({ length: 20 }, (_, i) => `[ab]*a[ab]{20}x${i}`),
      jsonKeys: [],
      cardNumbers: false
    };
    let text = "";
    for (let i = 0; i < 1_900_000; i += 1) text += Math.random() < 0.5 ? "a" : "b";
    const data = `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"${text}"}]}}`;
    const limitMs = Math.min(3000, 1000 + Math.ceil((1000 * Buffer.byteLength(data)) / (1024 * 1024)));

    // Started first, so the time measured is the job's and not the child's start.
    await pool.mask({ rootOrgId: "org-a", rulesKey: "ok", rules: NO_RULES, kind: "body", data: `{"a":1}` });

    let lag = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      lag = Math.max(lag, now - last - 20);
      last = now;
    }, 20);
    const started = performance.now();
    const { outcome, chargedMs } = await pool.mask({
      rootOrgId: "org-a",
      rulesKey: "slow",
      rules: slow,
      kind: "body",
      data
    });
    const elapsed = performance.now() - started;
    clearInterval(ticker);

    expect(reasonOf(outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.tooSlow);
    expect(elapsed).toBeGreaterThanOrEqual(limitMs - 50);
    expect(elapsed).toBeLessThan(limitMs + 500);
    expect(chargedMs).toBe(limitMs * MCP_MASK_POOL_LIMITS.timeoutChargeMultiplier);
    // The API's event loop kept running while the child was stuck.
    expect(lag).toBeLessThan(1000);

    const rules = { patterns: [EMAIL], jsonKeys: [], cardNumbers: false };
    const next = await pool.mask({
      rootOrgId: "org-a",
      rulesKey: "k1",
      rules,
      kind: "body",
      data: `{"a":"ada@acme.com"}`
    });
    expect(next.outcome).toEqual({ masked: true, body: `{"a":"[MASKED]"}` });
  }, 30_000);
});

describe("the masking child's start", () => {
  it("gives the child none of the API's environment", async () => {
    const secrets = {
      DB_CONNECTION_URI: "postgres://infisical:db-secret@db/infisical",
      AUTH_SECRET: "auth-secret-value",
      ENCRYPTION_KEY: "encryption-key-value"
    };
    const before = { ...process.env };
    Object.assign(process.env, secrets);
    try {
      const pool = poolOf({ childPath: FAKE_CHILD });
      const env = JSON.parse(bodyOf((await ask(pool, "env")).outcome)) as Record<string, string>;
      Object.keys(secrets).forEach((name) => expect(env).not.toHaveProperty(name));
      const values = Object.values(env).join("\n");
      Object.values(secrets).forEach((value) => expect(values).not.toContain(value));
      ["PATH", "HOME", "NODE_ENV", "NODE_OPTIONS"].forEach((name) => expect(env).not.toHaveProperty(name));
    } finally {
      Object.keys(secrets).forEach((name) => {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      });
    }
  }, 20_000);

  it("passes its own node flags, never the API's", async () => {
    vi.spyOn(crypto, "getFips").mockReturnValue(0);
    try {
      const options = mcpMaskChildForkOptions("/app/dist/mcp-mask-child.mjs", { ...MCP_MASK_POOL_LIMITS });
      expect(options.env).toEqual({});
      expect(options.execArgv).toEqual(["--max-old-space-size=256"]);
      expect(options.serialization).toBe("advanced");
    } finally {
      vi.restoreAllMocks();
    }

    // The real child runs in whatever mode this process is in, so its flags follow it.
    const pool = poolOf({ childPath: FAKE_CHILD });
    const argv = JSON.parse(bodyOf((await ask(pool, "argv")).outcome)) as string[];
    const fips = crypto.getFips() === 1 ? ["--force-fips"] : [];
    expect(argv).toEqual(["--max-old-space-size=256", ...fips, "--import", "tsx"]);
  }, 20_000);

  it("passes FIPS on to the child with only the two variables OpenSSL needs", () => {
    const before = { ...process.env };
    Object.assign(process.env, {
      OPENSSL_CONF: "/app/nodejs.fips.cnf",
      OPENSSL_MODULES: "/usr/local/lib/ossl-modules",
      AUTH_SECRET: "auth-secret-value"
    });
    vi.spyOn(crypto, "getFips").mockReturnValue(1);
    try {
      const options = mcpMaskChildForkOptions("/app/dist/mcp-mask-child.mjs", { ...MCP_MASK_POOL_LIMITS });
      expect(options.env).toEqual({
        OPENSSL_CONF: "/app/nodejs.fips.cnf",
        OPENSSL_MODULES: "/usr/local/lib/ossl-modules"
      });
      expect(options.execArgv).toEqual(["--max-old-space-size=256", "--force-fips"]);
    } finally {
      vi.restoreAllMocks();
      ["OPENSSL_CONF", "OPENSSL_MODULES", "AUTH_SECRET"].forEach((name) => {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      });
    }
  });
});

describe("the masking pool", () => {
  it("replaces a child that says it holds too much memory, after the reply it just masked", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD });
    const firstPid = Number(bodyOf((await ask(pool, "over-memory")).outcome));
    const nextPid = Number(bodyOf((await ask(pool, "pid")).outcome));
    expect(nextPid).not.toBe(firstPid);
    expect(Number(bodyOf((await ask(pool, "pid")).outcome))).toBe(nextPid);
    await vi.waitFor(() => expect(isAlive(firstPid)).toBe(false));
  }, 20_000);

  it("kills a child that doesn't answer in time, withholds the reply and charges five times the limit", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD, limits: { jobBaseMs: 300, maxJobMs: 300 } });
    const firstPid = Number(bodyOf((await ask(pool, "pid")).outcome));

    const started = performance.now();
    const { outcome, chargedMs } = await ask(pool, "stuck");
    const elapsed = performance.now() - started;
    expect(reasonOf(outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.tooSlow);
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(800);
    expect(chargedMs).toBe(1500);

    const nextPid = Number(bodyOf((await ask(pool, "pid")).outcome));
    expect(nextPid).not.toBe(firstPid);
    await vi.waitFor(() => expect(isAlive(firstPid)).toBe(false));
  }, 20_000);

  it("grows the time limit with the reply's size, up to the cap", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD, limits: { jobBaseMs: 100, jobMsPerMiB: 400, maxJobMs: 400 } });
    await ask(pool, "echo");
    const timed = async (data: string) => {
      const started = performance.now();
      const result = await ask(pool, data);
      return { ...result, elapsed: performance.now() - started };
    };
    const small = await timed("stuck");
    expect(small.chargedMs).toBe(5 * 101);
    const half = await timed(`stuck:${"x".repeat(512 * 1024 - 6)}`);
    expect(half.chargedMs).toBe(5 * 300);
    expect(half.elapsed).toBeGreaterThan(small.elapsed);
    const large = await timed(`stuck:${"x".repeat(2 * 1024 * 1024)}`);
    expect(large.chargedMs).toBe(5 * 400);
  }, 20_000);

  it("serves orgs in turn, so one org's backlog doesn't hold up another", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD });
    const order: string[] = [];
    const run = (name: string, rootOrgId: string) =>
      ask(pool, `wait:20:${name}`, rootOrgId).then(() => {
        order.push(name);
      });
    await Promise.all([
      run("a1", "org-a"),
      run("a2", "org-a"),
      run("a3", "org-a"),
      run("b1", "org-b"),
      run("c1", "org-c"),
      run("b2", "org-b")
    ]);
    expect(order).toEqual(["a1", "b1", "c1", "a2", "b2", "a3"]);
  }, 20_000);

  it("answers busy once an org's queue or the whole queue is full, without touching the child", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD, limits: { maxQueuedPerOrg: 2, maxQueued: 3 } });
    const waiting = [ask(pool, "wait:150", "org-a"), ask(pool, "wait:150", "org-a")];
    expect(pool.hasRoom("org-a")).toBe(false);
    expect(pool.hasRoom("org-b")).toBe(true);
    const refused = await ask(pool, "echo", "org-a");
    expect(refused).toEqual({ outcome: { withheld: true, reason: MCP_MASKING_WITHHELD_REASONS.busy }, chargedMs: 0 });

    waiting.push(ask(pool, "wait:150", "org-b"));
    expect(pool.hasRoom("org-b")).toBe(false);
    expect(pool.hasRoom("org-c")).toBe(false);
    expect(reasonOf((await ask(pool, "echo", "org-c")).outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.busy);

    (await Promise.all(waiting)).forEach(({ outcome }) => expect(reasonOf(outcome)).toBeNull());
    expect(pool.hasRoom("org-a")).toBe(true);
    expect(pool.hasRoom("org-c")).toBe(true);
  }, 20_000);

  it("answers busy for a reply that waited too long behind others", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD, limits: { maxWaitMs: 150 } });
    await ask(pool, "echo");
    const front = ask(pool, "wait:600");
    const behind = await ask(pool, "echo");
    expect(behind).toEqual({ outcome: { withheld: true, reason: MCP_MASKING_WITHHELD_REASONS.busy }, chargedMs: 0 });
    expect(reasonOf((await front).outcome)).toBeNull();
  }, 20_000);

  it("withholds the reply a crash interrupted and masks the next one in a new child", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD });
    const crashed = await ask(pool, "crash");
    expect(reasonOf(crashed.outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.failed);
    expect(bodyOf((await ask(pool, "echo")).outcome)).toBe("echo");
  }, 20_000);

  it("ignores an answer that isn't to the job it sent", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD });
    expect(bodyOf((await ask(pool, "stale")).outcome)).toBe("the right answer");
    expect(bodyOf((await ask(pool, "echo")).outcome)).toBe("echo");
  }, 20_000);

  it("drops a waiting reply when the app disconnects", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD });
    const gone = new AbortController();
    const front = ask(pool, "wait:200");
    const behind = ask(pool, "echo", "org-a", gone.signal);
    gone.abort();
    expect(reasonOf((await behind).outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.failed);
    expect(pool.hasRoom("org-a")).toBe(true);
    await front;

    const already = await ask(pool, "echo", "org-a", gone.signal);
    expect(reasonOf(already.outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.failed);
  }, 20_000);

  it("stops for a while when the child keeps failing to start, withholding every reply", async () => {
    const pool = poolOf({ childPath: DYING_CHILD, limits: { maxFailedStarts: 2, unavailableMs: 60_000 } });
    const first = await ask(pool, "echo");
    expect(reasonOf(first.outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.failed);
    expect(pool.hasRoom("org-a")).toBe(false);

    const started = performance.now();
    const next = await ask(pool, "echo", "org-b");
    expect(reasonOf(next.outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.failed);
    expect(performance.now() - started).toBeLessThan(50);
  }, 30_000);

  it("starts the child again once the stop is over", async () => {
    const pool = poolOf({ childPath: DYING_CHILD, limits: { maxFailedStarts: 1, unavailableMs: 200 } });
    await ask(pool, "echo");
    expect(pool.hasRoom("org-a")).toBe(false);
    await vi.waitFor(() => expect(pool.hasRoom("org-a")).toBe(true), { timeout: 2000 });
  }, 30_000);

  it("leaves no child behind after close, and withholds what was waiting", async () => {
    const pool = poolOf({ childPath: FAKE_CHILD });
    const pid = Number(bodyOf((await ask(pool, "pid")).outcome));
    expect(isAlive(pid)).toBe(true);

    const interrupted = ask(pool, "wait:5000");
    const queued = ask(pool, "echo", "org-b");
    await pool.close();
    expect(isAlive(pid)).toBe(false);
    expect(reasonOf((await interrupted).outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.failed);
    expect(reasonOf((await queued).outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.failed);

    expect(pool.hasRoom("org-a")).toBe(false);
    expect(reasonOf((await ask(pool, "echo")).outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.failed);
  }, 20_000);

  it("starts no child until a reply needs masking", async () => {
    const pool = poolOf({ childPath: "/nonexistent/mcp-mask-child.mjs" });
    expect(pool.hasRoom("org-a")).toBe(true);
    await pool.close();
  });
});
