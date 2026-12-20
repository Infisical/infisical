import { beforeEach, describe, expect, test, vi } from "vitest";

import type { TStreamEventPayload } from "../../../ce/services/dependencies";
import { LogStreamHttp } from "../log-stream-http";
import { SplunkClient } from "./client";

const { sentRequests, allowPrivateIpsSent } = vi.hoisted(() => ({
  sentRequests: [] as { body: string; contentType: string; url: string }[],
  allowPrivateIpsSent: [] as unknown[]
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// Only safeRequest's URL validation is stubbed, because the real one resolves DNS. The stub still dispatches through
// the axios instance below, so the on-wire assertions stay on real behaviour.
vi.mock("@app/lib/validator", () => ({
  safeRequest: {
    post: async (url: string, data: unknown, options: Record<string, unknown> = {}) => {
      const { allowPrivateIps, ...axiosOpts } = options;
      allowPrivateIpsSent.push(allowPrivateIps);
      const { request } = await import("@app/lib/config/request");

      return request.request({ ...axiosOpts, method: "POST", url, data });
    }
  }
}));

// A real axios instance with a capturing adapter, because the adapter receives `config.data` after transformRequest
// has run, so these assertions are on the actual on-wire bytes. Spying on the post instead would only prove what we
// handed axios, and the bug this file guards is axios re-encoding a body that was already correct at the call site.
vi.mock("@app/lib/config/request", async (importOriginal) => {
  const { default: axios } = await vi.importActual<typeof import("axios")>("axios");

  return {
    ...(await importOriginal<typeof import("@app/lib/config/request")>()),
    request: axios.create({
      adapter: async (config) => {
        sentRequests.push({
          body: config.data as string,
          contentType: String(config.headers["Content-Type"]),
          url: String(config.url)
        });

        return { data: {}, status: 200, statusText: "OK", headers: {}, config };
      }
    })
  };
});

// Reads a HEC body the way a collector does: a stream of concatenated JSON objects with no separator. Returns the
// events it could frame, so a body that was re-encoded into a single quoted string yields none.
const readConcatenatedJson = (raw: string): Record<string, unknown>[] => {
  const events: Record<string, unknown>[] = [];
  let start = 0;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        events.push(JSON.parse(raw.slice(start, i + 1)) as Record<string, unknown>);
        start = i + 1;
      }
    }
  }

  return events;
};

const CREDENTIALS = { hostname: "hec.example.com", token: "hec-token" };

const client = () => new SplunkClient(new LogStreamHttp(false), "https://app.infisical.com");

// createdAt is a string, not a Date: the payload reaches a provider after a jsonb round trip through the outbox, so
// that is the shape production actually delivers.
const buildLog = (idx: number): TStreamEventPayload => ({
  id: `log-${idx}`,
  event: { type: "get-secrets" },
  createdAt: new Date(Date.UTC(2026, 5, 11, 22, 7, 30, 732) + idx * 1_000).toISOString()
});

describe("SplunkClient HEC port", () => {
  beforeEach(() => {
    sentRequests.length = 0;
  });

  // Credentials stored before the port field existed decrypt without one, so undefined has to keep resolving to 8088
  // or every pre-existing self-managed stream breaks.
  test.each([
    ["no port", undefined, "https://hec.example.com:8088/services/collector/event"],
    ["port 8088", 8088, "https://hec.example.com:8088/services/collector/event"],
    ["port 443, as paid Splunk Cloud stacks require", 443, "https://hec.example.com:443/services/collector/event"],
    ["a custom port", 19088, "https://hec.example.com:19088/services/collector/event"]
  ])("should post logs to %s", async (_label, port, expected) => {
    // Action
    await client().sendBatch({ ...CREDENTIALS, port }, [buildLog(0)]);

    // Assert
    expect(sentRequests.map((entry) => entry.url)).toEqual([expected]);
  });

  test("should ping the configured port when validating credentials", async () => {
    // Action
    await client().validateCredentials({ ...CREDENTIALS, port: 443 });

    // Assert
    expect(sentRequests.map((entry) => entry.url)).toEqual(["https://hec.example.com:443/services/collector/event"]);
  });
});

describe("SplunkClient.sendBatch", () => {
  beforeEach(() => {
    sentRequests.length = 0;
  });

  test("should send nothing for an empty batch", async () => {
    // Action
    await client().sendBatch(CREDENTIALS, []);

    // Assert
    expect(sentRequests).toHaveLength(0);
  });

  // 1 event happens to survive axios' default transform (the body parses as JSON, so it is passed through); 2+ is
  // where the re-encoding hit, so batch sizes are covered either side of that boundary.
  test.each([1, 2, 3, 28])("should send %i event(s) as concatenated JSON objects", async (count) => {
    // Setup
    const auditLogs = Array.from({ length: count }, (_, i) => buildLog(i));

    // Action
    await client().sendBatch(CREDENTIALS, auditLogs);

    // Assert
    expect(sentRequests).toHaveLength(1);
    const { body, contentType } = sentRequests[0];
    // HEC requires a JSON content type, which is what makes axios' default transform apply.
    expect(contentType).toBe("application/json");
    expect(body.startsWith('"')).toBe(false);
    expect(body).not.toContain('\\"');
    const events = readConcatenatedJson(body);
    expect(events).toHaveLength(count);
    expect(events.map((entry) => entry.event)).toEqual(auditLogs);
    events.forEach((entry) => {
      expect(entry).toMatchObject({ source: "infisical", sourcetype: "_json", host: "app.infisical.com" });
      expect(typeof entry.time).toBe("number");
    });
  });

  // HEC only reads the event timestamp from `time`, and wants UNIX `<sec>.<ms>` (its own example is 1433188255.500).
  // 1781215650.732 is 2026-06-11T22:07:30.732Z, buildLog(0)'s createdAt. Both input shapes are covered because
  // production produces both: a Date on the live path, an ISO string once the payload has been through the outbox's
  // jsonb column.
  test.each([
    ["an ISO string", (idx: number) => buildLog(idx)],
    ["a Date", (idx: number) => ({ ...buildLog(idx), createdAt: new Date(buildLog(idx).createdAt) })]
  ])("should stamp HEC time from the event's createdAt (%s), not the time of delivery", async (_label, build) => {
    // Action
    await client().sendBatch(CREDENTIALS, [build(0), build(1)]);

    // Assert
    const events = readConcatenatedJson(sentRequests[0].body);
    expect(events.map((entry) => entry.time)).toEqual([1781215650.732, 1781215651.732]);
  });

  test("should ignore an unparseable createdAt rather than emitting a null timestamp", async () => {
    // Setup
    const before = Date.now() / 1000;

    // Action
    await client().sendBatch(CREDENTIALS, [{ id: "log-x", event: {}, createdAt: "not-a-date" }]);

    // Assert
    const [entry] = readConcatenatedJson(sentRequests[0].body);
    expect(typeof entry.time).toBe("number");
    expect(entry.time as number).toBeGreaterThanOrEqual(before);
  });

  test("should fall back to the current time when the log carries no createdAt", async () => {
    // Setup
    const before = Date.now() / 1000;
    const auditLog = { id: "log-x", event: { type: "get-secrets" } } as unknown as TStreamEventPayload;

    // Action
    await client().sendBatch(CREDENTIALS, [auditLog]);

    // Assert
    const [entry] = readConcatenatedJson(sentRequests[0].body);
    expect(entry.time as number).toBeGreaterThanOrEqual(before);
    expect(entry.time as number).toBeLessThanOrEqual(Date.now() / 1000);
  });
});

describe("SplunkClient internal addresses", () => {
  beforeEach(() => {
    sentRequests.length = 0;
    allowPrivateIpsSent.length = 0;
  });

  test.each([false, true])("should allow internal addresses only when the instance does (%s)", async (allow) => {
    // Setup
    const splunk = new SplunkClient(new LogStreamHttp(allow), "https://app.infisical.com");

    // Action
    await splunk.validateCredentials(CREDENTIALS);
    await splunk.sendBatch(CREDENTIALS, [buildLog(0)]);

    // Assert
    expect(allowPrivateIpsSent).toEqual([allow, allow]);
  });
});

describe("SplunkClient.restoreMaskedValues", () => {
  test("should keep the stored port when the update omits it", async () => {
    // Setup
    const readStored = vi.fn(async () => ({ hostname: "splunk.example.com", port: 443, token: "token-1" }));

    // Action
    const restored = await client().restoreMaskedValues(
      { hostname: "splunk.example.com", token: "token-2" },
      readStored
    );

    // Assert
    expect(restored).toEqual({ hostname: "splunk.example.com", port: 443, token: "token-2" });
  });

  test("should use the port from the update without reading the stored credentials when it is provided", async () => {
    // Setup
    const readStored = vi.fn(async () => ({ hostname: "splunk.example.com", port: 443, token: "token-1" }));

    // Action
    const restored = await client().restoreMaskedValues(
      { hostname: "splunk.example.com", port: 9000, token: "token-1" },
      readStored
    );

    // Assert
    expect(restored).toEqual({ hostname: "splunk.example.com", port: 9000, token: "token-1" });
    expect(readStored).not.toHaveBeenCalled();
  });

  test("should leave the port unset when the stream never had one", async () => {
    // Setup
    const readStored = vi.fn(async () => ({ hostname: "splunk.example.com", token: "token-1" }));

    // Action
    const restored = await client().restoreMaskedValues(
      { hostname: "splunk.example.com", token: "token-1" },
      readStored
    );

    // Assert
    expect(restored).toEqual({ hostname: "splunk.example.com", port: undefined, token: "token-1" });
  });
});
