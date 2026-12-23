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

  it("reads a multiline double-quoted value that holds an escaped quote", async () => {
    mockForgeEnv('KEY="line one \\"x\\"\nline two"\nNEXT=1');

    const secrets = await LaravelForgeSyncFns.getSecrets(secretSync);

    expect(secrets.KEY.value).toBe('line one "x"\nline two');
    expect(secrets.NEXT.value).toBe("1");
  });

  it("returns escape sequences as they are written in the file", async () => {
    mockForgeEnv(['MESSAGE="hello\\nwide world"', 'PRICE="costs \\$5"'].join("\n"));

    const secrets = await LaravelForgeSyncFns.getSecrets(secretSync);

    expect(secrets.MESSAGE.value).toBe("hello\\nwide world");
    expect(secrets.PRICE.value).toBe("costs \\$5");
  });

  it("keeps the variables after a value whose closing quote is escaped", async () => {
    mockForgeEnv(['DIR="C:\\my dir\\"', "DB_PASS=secret", 'APP_NAME="My App"'].join("\n"));

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ DIR: "C:\\my dir\\" }));

    expect(writtenEnv()).toBe(['DIR="C:\\\\my dir\\\\"', "DB_PASS=secret", 'APP_NAME="My App"'].join("\n"));
  });

  it("keeps the variables after a multiline value whose closing quote is escaped", async () => {
    mockForgeEnv(['DIRS="one', 'C:\\my dir\\"', "DB_PASS=secret", 'APP_NAME="App"'].join("\n"));

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ DIRS: "two" }));

    expect(writtenEnv()).toBe(["DIRS=two", "DB_PASS=secret", 'APP_NAME="App"'].join("\n"));
  });

  it("keeps every line of a multiline value that Laravel rejects", async () => {
    const existing = 'PATTERN="^\\d+\n\\w+$"\nNEXT=1';
    mockForgeEnv(existing);

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ API_KEY: "abc" }));

    expect(writtenEnv()).toBe(`${existing}\nAPI_KEY=abc`);
  });

  it("quotes a synced value that is unquoted in the file", async () => {
    mockForgeEnv("PASSWORD=p4ss #word");

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ PASSWORD: "p4ss #word" }));

    expect(writtenEnv()).toBe('PASSWORD="p4ss #word"');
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

  it("writes an imported value back as it was", async () => {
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

  it("keeps the newline escapes of a certificate stored on one line", async () => {
    mockForgeEnv("# .env");
    const cert = "-----BEGIN CERTIFICATE-----\\nMIIabc\\n-----END CERTIFICATE-----";

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ CERT_CHAIN: cert }));
    const firstWrite = writtenEnv();
    expect(firstWrite).toBe(`CERT_CHAIN="${cert}"`);

    requestPut.mockClear();
    mockForgeEnv(firstWrite);
    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ CERT_CHAIN: cert }));
    expect(writtenEnv()).toBe(firstWrite);
  });

  it("escapes a backslash that Laravel rejects or that would escape the closing quote", async () => {
    mockForgeEnv("# .env");

    await LaravelForgeSyncFns.syncSecrets(secretSync, payloadOf({ DIR: "C:\\work dir\\", NEXT: "1" }));

    expect(writtenEnv()).toBe(['DIR="C:\\\\work dir\\\\"', "NEXT=1"].join("\n"));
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
