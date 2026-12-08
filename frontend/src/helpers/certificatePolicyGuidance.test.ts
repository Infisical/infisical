import { describe, expect, it } from "vitest";

import {
  CertRequestReference,
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType
} from "@app/helpers/certificateConstants";
import { TCertificatePolicy } from "@app/hooks/api/certificatePolicies";

import {
  buildPolicyRules,
  evaluateSubjectStep,
  withRequiredRows
} from "./certificatePolicyGuidance";

const requiredCommonNameSan = (type: CertSubjectAlternativeNameType) =>
  buildPolicyRules({
    sans: [{ type, required: [CertRequestReference.COMMON_NAME] }]
  } as unknown as TCertificatePolicy);

const sanSection = (type: CertSubjectAlternativeNameType, commonName: string, sanValue: string) =>
  evaluateSubjectStep({
    rules: requiredCommonNameSan(type),
    subjectAttributes: [{ type: CertSubjectAttributeType.COMMON_NAME, value: commonName }],
    subjectAltNames: [{ type, value: sanValue }],
    isSubjectSectionShown: true,
    isSanSectionShown: true
  }).sans;

describe("evaluateSubjectStep with a required common name SAN", () => {
  it("matches an IP address common name by address, not by spelling", () => {
    const sans = sanSection(CertSubjectAlternativeNameType.IP_ADDRESS, "::1", "0:0:0:0:0:0:0:1");

    expect(sans.isBlocking).toBe(false);
  });

  it("treats a trailing dot on the common name as the same DNS name", () => {
    const sans = sanSection(
      CertSubjectAlternativeNameType.DNS_NAME,
      "app.example.com.",
      "app.example.com"
    );

    expect(sans.isBlocking).toBe(false);
  });

  it("still blocks when the SAN is a different name", () => {
    const sans = sanSection(
      CertSubjectAlternativeNameType.DNS_NAME,
      "app.example.com",
      "other.example.com"
    );

    expect(sans.isBlocking).toBe(true);
  });
});

describe("evaluateSubjectStep with a SAN row the profile fills from the common name", () => {
  it("checks it against the policy like any other row", () => {
    const { sans } = evaluateSubjectStep({
      rules: buildPolicyRules({
        sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, allowed: ["*.example.com"] }]
      } as unknown as TCertificatePolicy),
      subjectAttributes: [{ type: CertSubjectAttributeType.COMMON_NAME, value: "app.other.org" }],
      subjectAltNames: [
        {
          type: CertSubjectAlternativeNameType.DNS_NAME,
          value: "app.other.org",
          isFromCommonName: true
        }
      ],
      isSubjectSectionShown: true,
      isSanSectionShown: true
    });

    expect(sans.isBlocking).toBe(true);
    expect(sans.rows[0].error).toBeDefined();
  });
});

describe("withRequiredRows with the profile's common name default SAN", () => {
  it("leaves a required wildcard DNS SAN to the row the common name fills", () => {
    const rules = buildPolicyRules({
      sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, required: ["*"] }]
    } as unknown as TCertificatePolicy);

    expect(
      withRequiredRows(
        rules,
        [],
        [],
        [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: CertRequestReference.COMMON_NAME }]
      ).subjectAltNames
    ).toEqual([]);
  });
});

describe("evaluateSubjectStep with a policy that blocks wildcards", () => {
  const evaluate = (
    commonName: string,
    sans: { type: CertSubjectAlternativeNameType; value: string }[]
  ) =>
    evaluateSubjectStep({
      rules: buildPolicyRules({
        allowWildcardCertificates: false
      } as unknown as TCertificatePolicy),
      subjectAttributes: [{ type: CertSubjectAttributeType.COMMON_NAME, value: commonName }],
      subjectAltNames: sans,
      isSubjectSectionShown: true,
      isSanSectionShown: true
    });

  it("blocks a wildcard common name and DNS SAN", () => {
    const result = evaluate("*.example.com", [
      { type: CertSubjectAlternativeNameType.DNS_NAME, value: "*.example.com" }
    ]);

    expect(result.subject.isBlocking).toBe(true);
    expect(result.sans.isBlocking).toBe(true);
  });

  it("leaves specific names and other SAN types alone", () => {
    const result = evaluate("api.example.com", [
      { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
      { type: CertSubjectAlternativeNameType.EMAIL, value: "*@example.com" }
    ]);

    expect(result.subject.isBlocking).toBe(false);
    expect(result.sans.isBlocking).toBe(false);
  });

  it("blocks a non-ASCII common name and DNS SAN but accepts their xn-- form", () => {
    const blocked = evaluate("bücher.example.com", [
      { type: CertSubjectAlternativeNameType.DNS_NAME, value: "bücher.example.com" },
      { type: CertSubjectAlternativeNameType.EMAIL, value: "jürgen@example.com" }
    ]);

    expect(blocked.subject.isBlocking).toBe(true);
    expect(blocked.sans.rows.map((row) => Boolean(row.error))).toEqual([true, false]);

    const punycode = evaluate("xn--bcher-kva.example.com", [
      { type: CertSubjectAlternativeNameType.DNS_NAME, value: "xn--bcher-kva.example.com" }
    ]);

    expect(punycode.subject.isBlocking).toBe(false);
    expect(punycode.sans.isBlocking).toBe(false);
  });

  it("accepts an ASCII name with surrounding whitespace that submission trims", () => {
    const result = evaluate("api.example.com ", [
      { type: CertSubjectAlternativeNameType.DNS_NAME, value: "\tapi.example.com " }
    ]);

    expect(result.subject.isBlocking).toBe(false);
    expect(result.sans.isBlocking).toBe(false);
  });
});

describe("evaluateSubjectStep with a policy that allows wildcards", () => {
  it("leaves a non-ASCII common name and DNS SAN alone", () => {
    const result = evaluateSubjectStep({
      rules: buildPolicyRules({ allowWildcardCertificates: true } as unknown as TCertificatePolicy),
      subjectAttributes: [
        { type: CertSubjectAttributeType.COMMON_NAME, value: "bücher.example.com" }
      ],
      subjectAltNames: [
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "bücher.example.com" }
      ],
      isSubjectSectionShown: true,
      isSanSectionShown: true
    });

    expect(result.subject.isBlocking).toBe(false);
    expect(result.sans.isBlocking).toBe(false);
  });
});
