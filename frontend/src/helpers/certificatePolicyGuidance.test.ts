import { describe, expect, it } from "vitest";

import {
  CertRequestReference,
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType
} from "@app/helpers/certificateConstants";
import { TCertificatePolicy } from "@app/hooks/api/certificatePolicies";

import {
  buildPolicyRules,
  evaluateCustomExtensions,
  evaluateSubjectStep,
  validateCustomExtensionPattern,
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

  it("matches a Unicode DNS SAN against an xn-- common name", () => {
    const sans = sanSection(
      CertSubjectAlternativeNameType.DNS_NAME,
      "xn--bcher-kva.example.com",
      "bücher.example.com"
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

  it("blocks a non-ASCII common name but not a DNS SAN, which is converted to its xn-- form", () => {
    const blocked = evaluate("bücher.example.com", [
      { type: CertSubjectAlternativeNameType.DNS_NAME, value: "bücher.example.com" },
      { type: CertSubjectAlternativeNameType.EMAIL, value: "jürgen@example.com" }
    ]);

    expect(blocked.subject.isBlocking).toBe(true);
    expect(blocked.sans.rows.map((row) => Boolean(row.error))).toEqual([false, false]);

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

describe("evaluateSubjectStep with IP address rules", () => {
  const ipSans = (rule: { allowed?: string[]; denied?: string[] }, value: string) =>
    evaluateSubjectStep({
      rules: buildPolicyRules({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, ...rule }]
      } as unknown as TCertificatePolicy),
      subjectAttributes: [],
      subjectAltNames: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, value }],
      isSubjectSectionShown: true,
      isSanSectionShown: true
    }).sans;

  it("matches an address rule against every spelling of the address", () => {
    expect(ipSans({ allowed: ["*"], denied: ["2001:db8::1"] }, "2001:0db8:0:0::1").isBlocking).toBe(
      true
    );
    expect(ipSans({ allowed: ["10.0.0.1"] }, "010.000.000.001").isBlocking).toBe(false);
  });

  it("locks a required row whose address is written in another spelling", () => {
    const { sans } = evaluateSubjectStep({
      rules: buildPolicyRules({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, required: ["2001:db8::1"] }]
      } as unknown as TCertificatePolicy),
      subjectAttributes: [],
      subjectAltNames: [
        { type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "2001:DB8:0::1" }
      ],
      isSubjectSectionShown: true,
      isSanSectionShown: true
    });

    expect(sans.isBlocking).toBe(false);
    expect(sans.rows[0].isLocked).toBe(true);
  });

  it("matches wildcard rules written with padding or zero groups", () => {
    expect(ipSans({ allowed: ["*"], denied: ["010.0.0.*"] }, "10.0.0.1").isBlocking).toBe(true);
    expect(ipSans({ allowed: ["2001:db8:0:0:*"] }, "2001:db8::1").isBlocking).toBe(false);
    expect(ipSans({ allowed: ["2001:db8:0:0:*"] }, "2001:db8:1::1").isBlocking).toBe(true);
  });
});

describe("evaluateSubjectStep with internationalized DNS names", () => {
  const dnsSans = (
    rule: { allowed?: string[]; required?: string[]; denied?: string[] },
    value: string
  ) =>
    evaluateSubjectStep({
      rules: buildPolicyRules({
        sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, ...rule }]
      } as unknown as TCertificatePolicy),
      subjectAttributes: [],
      subjectAltNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value }],
      isSubjectSectionShown: true,
      isSanSectionShown: true
    }).sans;

  it("matches a Unicode name against a rule written in its xn-- form", () => {
    expect(
      dnsSans({ allowed: ["xn--bcher-kva.example.com"] }, "bücher.example.com").isBlocking
    ).toBe(false);
    expect(
      dnsSans({ required: ["xn--bcher-kva.example.com"] }, "bücher.example.com").isBlocking
    ).toBe(false);
    expect(
      dnsSans({ allowed: ["*"], denied: ["*.xn--bcher-kva.example"] }, "a.bücher.example")
        .isBlocking
    ).toBe(true);
  });

  it("still matches a rule written in Unicode as written", () => {
    expect(dnsSans({ allowed: ["bücher.example.com"] }, "bücher.example.com").isBlocking).toBe(
      false
    );
    expect(dnsSans({ allowed: ["bücher.example.com"] }, "other.example.com").isBlocking).toBe(true);
  });
});

describe("evaluateSubjectStep with internationalized URIs and domain components", () => {
  const uriSans = (rule: { allowed?: string[]; denied?: string[] }, value: string) =>
    evaluateSubjectStep({
      rules: buildPolicyRules({
        sans: [{ type: CertSubjectAlternativeNameType.URI, ...rule }]
      } as unknown as TCertificatePolicy),
      subjectAttributes: [],
      subjectAltNames: [{ type: CertSubjectAlternativeNameType.URI, value }],
      isSubjectSectionShown: true,
      isSanSectionShown: true
    }).sans;

  const domainComponents = (rule: { allowed?: string[] }, components: string[]) =>
    evaluateSubjectStep({
      rules: buildPolicyRules({
        subject: [{ type: CertSubjectAttributeType.DOMAIN_COMPONENT, ...rule }]
      } as unknown as TCertificatePolicy),
      subjectAttributes: components.map((value) => ({
        type: CertSubjectAttributeType.DOMAIN_COMPONENT,
        value
      })),
      subjectAltNames: [],
      isSubjectSectionShown: true,
      isSanSectionShown: true
    }).subject;

  it("matches a Unicode URI against a rule written in the form the API converts it to", () => {
    expect(
      uriSans(
        { allowed: ["https://xn--bcher-kva.example/%C3%BCber"] },
        "https://bücher.example/über"
      ).isBlocking
    ).toBe(false);
    expect(
      uriSans(
        { allowed: ["https://xn--bcher-kva.example/%C3%BCber"] },
        "https://bücher.example/other"
      ).isBlocking
    ).toBe(true);
  });

  it("matches a stored xn-- URI against a wildcard-scheme rule written in Unicode", () => {
    const stored = "https://xn--bcher-kva.example/manual";

    expect(uriSans({ allowed: ["*://bücher.example/*"] }, stored).isBlocking).toBe(false);
    expect(uriSans({ allowed: ["http*://bücher.example/*"] }, stored).isBlocking).toBe(false);
    expect(uriSans({ denied: ["*://bücher.example/*"] }, stored).isBlocking).toBe(true);
    expect(
      uriSans({ allowed: ["*://bücher.example/*"] }, "https://other.example/manual").isBlocking
    ).toBe(true);
  });

  it("matches Unicode domain components against a rule written in xn-- form", () => {
    expect(
      domainComponents({ allowed: ["xn--bcher-kva,example"] }, ["bücher", "example"]).isBlocking
    ).toBe(false);
    expect(
      domainComponents({ allowed: ["xn--bcher-kva,example"] }, ["other", "example"]).isBlocking
    ).toBe(true);
  });
});

describe("application policies rules check each OID on its own", () => {
  const OID = "1.3.6.1.4.1.311.21.10";
  const KDC = "1.3.6.1.5.2.3.5";
  const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
  const CLIENT_AUTH = "1.3.6.1.5.5.7.3.2";
  const errorFor = (
    rule: { allowed?: string[]; required?: string[]; denied?: string[] },
    value: string
  ) =>
    evaluateCustomExtensions({
      declarations: [],
      rows: [{ oid: OID, value }],
      rules: [{ oid: OID, ...rule }]
    }).errorsByOid[OID];

  it("accepts allowed OIDs in any order and refuses one the rule does not allow", () => {
    const rule = { allowed: [SERVER_AUTH, CLIENT_AUTH] };

    expect(errorFor(rule, `${CLIENT_AUTH},${SERVER_AUTH}`)).toBeUndefined();
    expect(errorFor(rule, `${SERVER_AUTH},${KDC}`)).toBe(
      `The list includes OIDs this policy does not allow: ${KDC}`
    );
  });

  it("requires each required OID somewhere in the list and refuses denied ones", () => {
    expect(errorFor({ required: [KDC], allowed: ["*"] }, SERVER_AUTH)).toBe(
      `The list must include: ${KDC}`
    );
    expect(errorFor({ required: [KDC], allowed: ["*"] }, `${SERVER_AUTH},${KDC}`)).toBeUndefined();
    expect(errorFor({ denied: [KDC] }, `${SERVER_AUTH},${KDC}`)).toBe(
      `The list includes OIDs this policy denies: ${KDC}`
    );
  });

  it("refuses a rule entry that holds more than one OID", () => {
    expect(validateCustomExtensionPattern(OID, `${SERVER_AUTH},${CLIENT_AUTH}`)).not.toBeNull();
    expect(validateCustomExtensionPattern(OID, SERVER_AUTH)).toBeNull();
    expect(validateCustomExtensionPattern(OID, "*")).toBeNull();
  });

  it("says the policy needs editing when a saved rule entry holds several OIDs", () => {
    const stale = `This policy's rule lists ${SERVER_AUTH},${CLIENT_AUTH}, but each entry must be a single OID. The policy needs editing so each entry is one OID.`;

    expect(
      errorFor({ allowed: [`${SERVER_AUTH},${CLIENT_AUTH}`] }, `${SERVER_AUTH},${CLIENT_AUTH}`)
    ).toBe(stale);
    expect(errorFor({ required: [`${SERVER_AUTH},${CLIENT_AUTH}`] }, SERVER_AUTH)).toBe(stale);
    expect(
      evaluateCustomExtensions({
        declarations: [],
        rows: [],
        rules: [{ oid: OID, required: [`${SERVER_AUTH},${CLIENT_AUTH}`] }]
      }).errorsByOid[OID]
    ).toBe(stale);
  });

  it("points an entry that is not an OID at a single-OID example", () => {
    expect(validateCustomExtensionPattern(OID, "serverAuth")).toBe(
      "Enter a single OID with no spaces, for example 1.3.6.1.5.5.7.3.1"
    );
  });
});
