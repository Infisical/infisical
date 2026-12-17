import { describe, expect, test } from "vitest";

import { WindowsCertificateStorePkiSyncDestinationSchema } from "./windows-certificate-store-pki-sync-destination-schema";

const syncOptionsSchema = WindowsCertificateStorePkiSyncDestinationSchema.shape.syncOptions;

const parse = (options: Record<string, unknown>) =>
  syncOptionsSchema.safeParse({ certificateNameSchema: "{{certificateId}}", ...options });

const untouchedBinding = { siteName: "", ipAddress: "*", port: 443, hostname: "", sni: false };
const binding = {
  siteName: "Default Web Site",
  ipAddress: "*",
  port: 443,
  hostname: "www.example.com",
  sni: true
};

const issuePaths = (result: ReturnType<typeof parse>) =>
  result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));

describe("private key access rows", () => {
  test.each([[""], ["   "]])("an account row left as %j is ignored", (identity) => {
    const result = parse({ privateKeyAccess: [{ identity }] });
    expect(result.success).toBe(true);
    expect(result.success && result.data.privateKeyAccess).toEqual([]);
  });

  test("filled rows are kept and empty ones between them are dropped", () => {
    const result = parse({
      privateKeyAccess: [{ identity: "IIS_IUSRS" }, { identity: "" }, { identity: "DOMAIN\\svc" }]
    });
    expect(result.success && result.data.privateKeyAccess).toEqual([
      { identity: "IIS_IUSRS" },
      { identity: "DOMAIN\\svc" }
    ]);
  });

  test("an invalid account after an empty row is reported on its own row", () => {
    const result = parse({ privateKeyAccess: [{ identity: "" }, { identity: "bad/name" }] });
    expect(issuePaths(result)).toEqual(["privateKeyAccess.1.identity"]);
  });
});

describe("IIS binding rows", () => {
  test("a binding row left untouched is ignored", () => {
    const result = parse({ iisBindings: [untouchedBinding] });
    expect(result.success).toBe(true);
    expect(result.success && result.data.iisBindings).toEqual([]);
  });

  test("a binding row with its IP address and port cleared but nothing typed is ignored", () => {
    const result = parse({ iisBindings: [{ ...untouchedBinding, ipAddress: "", port: "" }] });
    expect(result.success && result.data.iisBindings).toEqual([]);
  });

  test.each([
    ["a hostname", { hostname: "www.example.com" }, ["iisBindings.0.siteName"]],
    ["another port", { port: "8443" }, ["iisBindings.0.siteName"]],
    ["an IP address", { ipAddress: "10.0.0.5" }, ["iisBindings.0.siteName"]],
    ["SNI on", { sni: true }, ["iisBindings.0.siteName", "iisBindings.0.hostname"]]
  ])("a row with only %s still validates", (_label, change, paths) => {
    const result = parse({ iisBindings: [{ ...untouchedBinding, ...change }] });
    expect(issuePaths(result).sort()).toEqual([...paths].sort());
  });

  test("SNI on with no hostname is reported on the hostname as SNI requires a hostname", () => {
    const result = parse({ iisBindings: [{ ...binding, hostname: "" }] });
    expect(
      result.success
        ? []
        : result.error.issues.map((issue) => [issue.path.join("."), issue.message])
    ).toEqual([["iisBindings.0.hostname", "SNI requires a hostname"]]);
  });

  test("errors keep the row they belong to when an untouched row comes first", () => {
    const result = parse({
      iisBindings: [untouchedBinding, { ...binding, siteName: "" }]
    });
    expect(issuePaths(result)).toEqual(["iisBindings.1.siteName"]);
  });

  test("a duplicate binding is reported on the second row, past an untouched row", () => {
    const result = parse({ iisBindings: [binding, untouchedBinding, binding] });
    expect(issuePaths(result)).toEqual(["iisBindings.2.port"]);
  });

  test("filled rows are kept and untouched ones are dropped", () => {
    const result = parse({ iisBindings: [untouchedBinding, binding] });
    expect(result.success && result.data.iisBindings).toEqual([binding]);
  });
});

describe("certificate name schema", () => {
  test.each([[""], ["   "], [undefined]])(
    "a name schema of %j is rejected on the field",
    (value) => {
      const result = syncOptionsSchema.safeParse({ certificateNameSchema: value });
      expect([...new Set(issuePaths(result))]).toEqual(["certificateNameSchema"]);
    }
  );

  test("a name schema that resolves to characters Windows refuses is rejected", () => {
    const result = syncOptionsSchema.safeParse({
      certificateNameSchema: "bad name/{{commonName}}"
    });
    expect([...new Set(issuePaths(result))]).toEqual(["certificateNameSchema"]);
  });

  test("the default name schema is accepted", () => {
    expect(syncOptionsSchema.safeParse({ certificateNameSchema: "{{commonName}}" }).success).toBe(
      true
    );
  });
});
