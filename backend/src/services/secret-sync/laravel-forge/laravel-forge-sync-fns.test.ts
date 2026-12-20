/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestGet, requestPut } = vi.hoisted(() => ({ requestGet: vi.fn(), requestPut: vi.fn() }));

vi.mock("@app/lib/config/request", () => ({ request: { get: requestGet, put: requestPut } }));
vi.mock("@app/services/secret-sync/secret-sync-fns", () => ({ matchesSchema: () => true }));

/* eslint-disable import/first */
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";

import { LaravelForgeSyncFns } from "./laravel-forge-sync-fns";

const syncOptions = { disableSecretDeletion: true };

// The environment file as Forge returns it, and the file the sync writes back
const mockForgeEnv = (content: string) => requestGet.mockResolvedValue({ data: { data: { attributes: { content } } } });
const writtenEnv = () => requestPut.mock.calls[0][1].environment as string;

const secretSync = {
  environment: { slug: "prod" },
  syncOptions,
  connection: { credentials: { apiToken: "token" } },
  destinationConfig: { orgSlug: "org", serverId: "1", siteId: "2" }
} as any;

const payloadOf = (secrets: Record<string, string>) => {
  const secretMap: Record<string, { value: string }> = {};
  Object.entries(secrets).forEach(([key, value]) => {
    secretMap[key] = { value };
  });
  return { flatten: () => secretMap } as unknown as TSecretSyncPayload;
};

describe("LaravelForgeSyncFns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requestPut.mockResolvedValue({});
  });

  it("writes a value holding both quote types so that it reads back unchanged", async () => {
    mockForgeEnv("# .env");
    const value = `it's "quoted" and a back\\slash`;

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ GREETING: value }));

    mockForgeEnv(writtenEnv());
    const secrets = await LaravelForgeSyncFns.getSecrets(secretSync);
    expect(secrets.GREETING.value).toBe(value);
  });

  it("keeps an escaped quote inside a double-quoted value", async () => {
    mockForgeEnv('APP_NAME="My \\"Best\\" App"');

    const secrets = await LaravelForgeSyncFns.getSecrets(secretSync);

    expect(secrets.APP_NAME.value).toBe('My "Best" App');
  });

  it("reads a multiline double-quoted value that holds an escaped quote", async () => {
    mockForgeEnv('KEY="line one \\"x\\"\nline two"\nNEXT=1');

    const secrets = await LaravelForgeSyncFns.getSecrets(secretSync);

    expect(secrets.KEY.value).toBe('line one "x"\nline two');
    expect(secrets.NEXT.value).toBe("1");
  });

  it("reads the escape sequences Laravel decodes inside double quotes", async () => {
    mockForgeEnv(['MESSAGE="hello\\nwide world"', 'COLUMNS="a\\tb"', 'PRICE="costs \\$5"'].join("\n"));

    const secrets = await LaravelForgeSyncFns.getSecrets(secretSync);

    expect(secrets.MESSAGE.value).toBe("hello\nwide world");
    expect(secrets.COLUMNS.value).toBe("a\tb");
    // \$ stays as written so that it is not turned into ${VAR} interpolation when written back
    expect(secrets.PRICE.value).toBe("costs \\$5");
  });

  it("writes existing variables back exactly as they were when it syncs other secrets", async () => {
    const existing = [
      'MESSAGE="hello \\nwide world"',
      'LINE_END="a\\r"',
      'PRICE="costs \\$5"',
      'GREETING="say \\"hi\\"\\nbye"',
      'SPACED="hello \\nworld"',
      // An escaped backslash before ${BASE} leaves the reference to be expanded by Laravel
      `URL="prefix \\\\\${BASE}"`
    ];
    mockForgeEnv(existing.join("\n"));

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ API_KEY: "abc" }));
    const firstWrite = writtenEnv();
    expect(firstWrite).toBe([...existing, "API_KEY=abc"].join("\n"));

    requestPut.mockClear();
    mockForgeEnv(firstWrite);
    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ API_KEY: "abc" }));
    expect(writtenEnv()).toBe(firstWrite);
  });

  it("rewrites an existing variable only when its value changes", async () => {
    mockForgeEnv([`URL="prefix \\\\\${BASE}"`, 'NAME="old name"'].join("\n"));
    const { URL: url } = await LaravelForgeSyncFns.getSecrets(secretSync);

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ URL: url.value, NAME: "new name" }));

    expect(writtenEnv()).toBe([`URL="prefix \\\\\${BASE}"`, 'NAME="new name"'].join("\n"));
  });

  it("keeps the spaces at the end of the first line of a multiline value", async () => {
    mockForgeEnv('MESSAGE="hello \nworld"\nNEXT=1');

    const secrets = await LaravelForgeSyncFns.getSecrets(secretSync);

    expect(secrets.MESSAGE.value).toBe("hello \nworld");
    expect(secrets.NEXT.value).toBe("1");
  });

  it("reads a large multiline value without rescanning earlier lines", async () => {
    const value = Array.from({ length: 10000 }, () => "x".repeat(100)).join("\n");
    mockForgeEnv(`CERT="${value}"\nNEXT=1`);

    const start = performance.now();
    const secrets = await LaravelForgeSyncFns.getSecrets(secretSync);

    // Rescanning the whole value after each line takes several seconds for this 1 MB value
    expect(performance.now() - start).toBeLessThan(1000);
    expect(secrets.CERT.value).toBe(value);
    expect(secrets.NEXT.value).toBe("1");
  });

  it("does not corrupt existing variables when it syncs other secrets", async () => {
    mockForgeEnv(['APP_NAME="My \\"Best\\" App"', "DB_HOST=127.0.0.1", "MAIL_FROM='Ops \"Team\"'"].join("\n"));

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ API_KEY: "abc" }));

    const after = await (async () => {
      mockForgeEnv(writtenEnv());
      return LaravelForgeSyncFns.getSecrets(secretSync);
    })();
    expect(after.APP_NAME.value).toBe('My "Best" App');
    expect(after.DB_HOST.value).toBe("127.0.0.1");
    expect(after.MAIL_FROM.value).toBe('Ops "Team"');
    expect(after.API_KEY.value).toBe("abc");
  });

  it("keeps the existing quoting for values that already worked", async () => {
    mockForgeEnv("# .env");

    await LaravelForgeSyncFns.syncSecrets(
      secretSync,
      payloadOf({ PLAIN: "abc", SPACED: "a b", APOSTROPHE: "it's", DOUBLE: 'say "hi"' })
    );

    expect(writtenEnv()).toBe(["PLAIN=abc", 'SPACED="a b"', `APOSTROPHE="it's"`, `DOUBLE='say "hi"'`].join("\n"));
  });
});
