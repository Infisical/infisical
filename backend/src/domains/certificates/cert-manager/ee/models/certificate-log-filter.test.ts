import { CertificateLogFilter, TAuditLogEventMetadataKey } from "./certificate-log-filter";
import { CertificateLookup } from "./certificate-lookup";

const filterOf = (value: string, matches: { id: string; serialNumber: string }[], certificateRequestIds: string[]) =>
  CertificateLogFilter.create({ lookup: CertificateLookup.parse(value), matches, certificateRequestIds });

describe("TAuditLogEventMetadataKey", () => {
  test("rejects a key no catalog event records, so a renamed key fails compilation", () => {
    // @ts-expect-error An open-ended metadata type must not widen the union to `string`.
    const key: TAuditLogEventMetadataKey = "notAnEventMetadataKey";

    expect(key).toBe("notAnEventMetadataKey");
  });
});

describe("CertificateLogFilter.create", () => {
  test("merges the matched certificates' IDs and serial spellings with the input, without duplicates", () => {
    const filter = filterOf(
      "8a1b2c",
      [
        { id: "cert-1", serialNumber: "8a1b2c".padStart(40, "0") },
        { id: "cert-2", serialNumber: "8a1b2c" }
      ],
      ["request-1", "request-1"]
    ).toJSON();

    expect(filter.certificateIds).toEqual(["cert-1", "cert-2"]);
    expect(filter.serialNumbers).toContain("8a1b2c");
    expect(filter.serialNumbers).toContain("8a1b2c".padStart(40, "0"));
    expect(new Set(filter.serialNumbers).size).toBe(filter.serialNumbers.length);
    expect(filter.certificateRequestIds).toEqual(["request-1"]);
    expect(filter.commonName).toBe("8a1b2c");
  });

  test("a matched certificate stored with an uppercase serial is matched in both cases", () => {
    const filter = filterOf(
      "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      [{ id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301", serialNumber: "35DC448B14D86FC1DE6603CC4F8A06D1E90C4EA0" }],
      []
    ).toJSON();

    expect(filter.serialNumbers).toEqual(
      expect.arrayContaining(["35DC448B14D86FC1DE6603CC4F8A06D1E90C4EA0", "35dc448b14d86fc1de6603cc4f8a06d1e90c4ea0"])
    );
  });

  test("a certificate ID input keeps the ID even when no row matches", () => {
    expect(filterOf("3f2504e0-4f89-41d3-9a0c-0305e82c3301", [], []).toJSON()).toEqual({
      certificateIds: ["3f2504e0-4f89-41d3-9a0c-0305e82c3301"],
      serialNumbers: [],
      certificateRequestIds: []
    });
  });
});

describe("CertificateLogFilter.toMetadataScope", () => {
  test("an empty filter produces no matchers, which the stores turn into no results", () => {
    expect(filterOf("   ", [], []).toMetadataScope()).toEqual({ anyOf: [] });
  });

  const CERT_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

  test("certificate IDs match single keys, ID lists, and the IDs inside certificate lists", () => {
    const { anyOf } = filterOf(CERT_ID, [], []).toMetadataScope();

    expect(anyOf).toContainEqual({ kind: "value", key: "certId", values: [CERT_ID] });
    expect(anyOf).toContainEqual({ kind: "list", key: "certificateIds", values: [CERT_ID] });
    expect(anyOf).toContainEqual({ kind: "objectList", key: "certificates", field: "id", values: [CERT_ID] });
  });

  test("certificate request IDs match the request key", () => {
    const { anyOf } = filterOf("not hex", [], ["request-1"]).toMetadataScope();

    expect(anyOf).toContainEqual({ kind: "value", key: "certificateRequestId", values: ["request-1"] });
  });

  test("a common name matches the name keys and the names inside certificate lists, case-insensitively", () => {
    const scope = filterOf("API.acme.internal", [], []).toMetadataScope();

    expect(scope).toEqual({
      anyOf: [
        { kind: "caseInsensitiveValue", key: "cn", value: "api.acme.internal" },
        { kind: "caseInsensitiveValue", key: "commonName", value: "api.acme.internal" },
        { kind: "caseInsensitiveObjectList", key: "certificates", field: "commonName", value: "api.acme.internal" }
      ]
    });
  });
});
