import { AsnConvert } from "@peculiar/asn1-schema";
import { CertificatePolicies, id_qt_csp, PolicyInformation, PolicyQualifierInfo } from "@peculiar/asn1-x509";
import * as x509 from "@peculiar/x509";
import * as asn1js from "asn1js";
import { describe, expect, it } from "vitest";

import { asNonSharedBuffer } from "@app/lib/fn";

import { joinPolicyViolations } from "../certificate-policy/certificate-policy-fns";
import {
  CertExtensionCriticality,
  certificateExtensionOidSchema,
  CUSTOM_EXTENSION_PRESET_OIDS
} from "./certificate-constants";
import {
  appendCustomExtensions,
  CUSTOM_EXTENSION_PRESETS_BY_OID,
  describeCustomExtensionValue,
  encodeCustomExtensionValue,
  findCsrCustomExtensionMismatch,
  findMicrosoftAutoenrollmentRuleProblems,
  findPresetCriticalityError,
  findUnsatisfiedCustomExtensionOids,
  isReservedExtensionOid,
  parseCustomExtensionsFromCertificate,
  parseExternallyIssuedCustomExtensions,
  parseImportedCustomExtensions,
  resolveCustomExtensions,
  TCustomExtensionRule,
  toRequestCustomExtensions,
  TProfileCustomExtension,
  validateCustomExtensionValue
} from "./certificate-extension-fns";

const SID_OID = "1.3.6.1.4.1.311.25.2";
const TEMPLATE_NAME_OID = "1.3.6.1.4.1.311.20.2";
const TEMPLATE_INFO_OID = "1.3.6.1.4.1.311.21.7";
const APPLICATION_POLICIES_OID = CUSTOM_EXTENSION_PRESET_OIDS.MS_APPLICATION_POLICIES;
const DOMAIN_CONTROLLER_POLICIES = "1.3.6.1.5.2.3.5,1.3.6.1.4.1.311.20.2.2,1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2";
const DOMAIN_CONTROLLER_POLICIES_DER =
  "3031300906072b060105020305300c060a2b060104018237140202300a06082b06010505070301300a06082b06010505070302";
const CUSTOM_OID = "1.3.6.1.4.1.99999.7.1";
const OPAQUE_OID = "1.3.6.1.4.1.311.21.20";
const SCT_LIST_OID = "1.3.6.1.4.1.11129.2.4.2";

const SID = "S-1-5-21-1004336348-1177238915-682003330-1103";

const buildCertificateWithExtension = async (oid: string, der: Buffer) => {
  const keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01",
    name: "CN=custom-extension-test",
    notBefore: new Date(),
    notAfter: new Date(Date.now() + 60 * 60 * 1000),
    keys,
    signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    extensions: [new x509.Extension(oid, false, asNonSharedBuffer(der))]
  });

  return Buffer.from(certificate.toString("pem"));
};

describe("certificateExtensionOidSchema", () => {
  it.each(["1.3.6.1.4.1.311.25.2", "2.999.1", "0.9.2342"])("accepts %s", (oid) => {
    expect(certificateExtensionOidSchema.safeParse(oid).success).toBe(true);
  });

  it.each([
    ["3.1.1", "first arc above 2"],
    ["1.", "trailing dot"],
    ["1.02.3", "leading zero"],
    ["1.40.2", "second arc above 39 under a first arc of 1"],
    ["", "empty"],
    [`1.3.${"9".repeat(70)}`, "over 64 characters"]
  ])("rejects %s (%s)", (oid) => {
    expect(certificateExtensionOidSchema.safeParse(oid).success).toBe(false);
  });
});

describe("isReservedExtensionOid", () => {
  it.each(["2.5.29.17", "2.5.29.15", "2.5.29.30", "1.3.6.1.5.5.7.1.1", "1.3.6.1.4.1.311.20.2.3"])(
    "reserves %s",
    (oid) => {
      expect(isReservedExtensionOid(oid)).toBe(true);
    }
  );

  it.each([SID_OID, TEMPLATE_NAME_OID, TEMPLATE_INFO_OID, CUSTOM_OID])("does not reserve %s", (oid) => {
    expect(isReservedExtensionOid(oid)).toBe(false);
  });
});

describe("preset encoders", () => {
  it("encodes the AD SID extension to the [MS-WCCE] byte layout", () => {
    const der = Buffer.from(encodeCustomExtensionValue(SID_OID, SID), "base64");

    expect(der.toString("hex")).toBe(
      "303fa03d060a2b060104018237190201a02f042d532d312d352d32312d313030343333363334382d313137373233383931352d3638323030333333302d31313033"
    );
  });

  it("encodes a certificate template name as a BMPString", () => {
    const der = Buffer.from(encodeCustomExtensionValue(TEMPLATE_NAME_OID, "Machine"), "base64");

    expect(der.toString("hex")).toBe("1e0e004d0061006300680069006e0065");
  });

  it("encodes certificate template information as a sequence", () => {
    const der = Buffer.from(encodeCustomExtensionValue(TEMPLATE_INFO_OID, "1.3.6.1.4.1.311.21.8.1.2:100.3"), "base64");

    expect(der.toString("hex")).toBe("3013060b2b06010401823715080102020164020103");
  });

  it("encodes application policies to the bytes AD CS writes for a domain controller", () => {
    const der = Buffer.from(encodeCustomExtensionValue(APPLICATION_POLICIES_OID, DOMAIN_CONTROLLER_POLICIES), "base64");

    expect(der.toString("hex")).toBe(DOMAIN_CONTROLLER_POLICIES_DER);
  });

  it("reads application policies back from the bytes AD CS writes, keeping their order", () => {
    const base64 = Buffer.from(DOMAIN_CONTROLLER_POLICIES_DER, "hex").toString("base64");

    expect(describeCustomExtensionValue(APPLICATION_POLICIES_OID, base64)).toBe(DOMAIN_CONTROLLER_POLICIES);
  });

  it("does not read back application policies that carry qualifiers", () => {
    const withQualifier = new CertificatePolicies([
      new PolicyInformation({
        policyIdentifier: "1.3.6.1.5.5.7.3.1",
        policyQualifiers: [
          new PolicyQualifierInfo({
            policyQualifierId: id_qt_csp,
            qualifier: new asn1js.IA5String({ value: "https://example.com/cps" }).toBER(false)
          })
        ]
      })
    ]);
    const base64 = Buffer.from(AsnConvert.serialize(withQualifier)).toString("base64");

    expect(describeCustomExtensionValue(APPLICATION_POLICIES_OID, base64)).toBeNull();
  });

  it.each([
    [SID_OID, SID],
    [TEMPLATE_NAME_OID, "Machine"],
    [APPLICATION_POLICIES_OID, "1.3.6.1.5.5.7.3.2,1.3.6.1.5.5.7.3.1"],
    [APPLICATION_POLICIES_OID, "1.3.6.1.4.1.311.20.2.2"],
    [APPLICATION_POLICIES_OID, "1.2.4294967295"],
    [TEMPLATE_INFO_OID, "1.3.6.1.4.1.311.21.8.1.2:100.3"],
    [TEMPLATE_INFO_OID, "1.3.6.1.4.1.311.21.8.1.2:100"]
  ])("round-trips %s", (oid, value) => {
    expect(describeCustomExtensionValue(oid, encodeCustomExtensionValue(oid, value))).toBe(value);
  });

  it("every preset declares a spec-correct criticality", () => {
    expect(Object.values(CUSTOM_EXTENSION_PRESETS_BY_OID).map((preset) => preset.critical)).toEqual([
      false,
      false,
      false,
      false,
      false
    ]);
  });
});

describe("application policies validation", () => {
  const MALFORMED =
    "Value must be a comma-separated list of object identifiers with no spaces, for example 1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2";
  const BAD_OID =
    "Each object identifier must be at most 64 characters, and its second number must be 39 or lower when it starts with 0 or 1";

  it.each([
    ["", MALFORMED],
    ["1.3.6.1.5.5.7.3.1, 1.3.6.1.5.5.7.3.2", MALFORMED],
    ["abc", MALFORMED],
    ["1.3.6.1.5.5.7.3.1,", MALFORMED],
    ["1.50.1", BAD_OID],
    ["2.25.562949953421312", "Each number in an object identifier must be 4294967295 or lower"],
    [`1.3.${"9".repeat(15)}.${"9".repeat(15)}.${"9".repeat(15)}.${"9".repeat(15)}`, BAD_OID],
    [
      "1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2,1.3.6.1.5.5.7.3.1",
      "Object identifier 1.3.6.1.5.5.7.3.1 is listed more than once"
    ],
    [
      Array.from({ length: 21 }, (_, index) => `1.3.6.1.4.1.99999.${index}`).join(","),
      "Application policies can list at most 20 object identifiers"
    ]
  ])("refuses %s", (value, message) => {
    expect(validateCustomExtensionValue(APPLICATION_POLICIES_OID, value)).toBe(message);
  });

  it.each([
    DOMAIN_CONTROLLER_POLICIES,
    "2.999.1",
    Array.from({ length: 20 }, (_, index) => `1.3.6.1.4.1.99999.${index}`).join(",")
  ])("accepts %s", (value) => {
    expect(validateCustomExtensionValue(APPLICATION_POLICIES_OID, value)).toBeNull();
  });

  it("refuses a request that marks application policies critical", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [],
      rules: null,
      requestExtensions: [{ oid: APPLICATION_POLICIES_OID, value: DOMAIN_CONTROLLER_POLICIES, critical: true }]
    });

    expect(errors).toEqual([
      `Custom extension '${APPLICATION_POLICIES_OID}' is always emitted as non-critical, so its criticality cannot be set.`
    ]);
  });

  it("refuses a policy rule saved before the preset existed that pins application policies critical", () => {
    const { extensions, errors } = resolveCustomExtensions({
      rules: [{ oid: APPLICATION_POLICIES_OID, allowed: ["*"], critical: CertExtensionCriticality.CRITICAL }],
      requestExtensions: [{ oid: APPLICATION_POLICIES_OID, value: DOMAIN_CONTROLLER_POLICIES }]
    });

    expect(extensions).toEqual([]);
    expect(errors).toEqual([
      `Custom extension '${APPLICATION_POLICIES_OID}' is always emitted as non-critical, but this policy's rule for it sets a different criticality. Save the policy again without a criticality on that rule.`
    ]);
  });

  it("skips an old critical pin on application policies when nothing supplies a value", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [{ oid: APPLICATION_POLICIES_OID }],
      rules: [{ oid: APPLICATION_POLICIES_OID, allowed: ["*"], critical: CertExtensionCriticality.CRITICAL }]
    });

    expect(errors).toEqual([]);
    expect(extensions).toEqual([]);
  });

  it("skips a profile saved critical under an old pin when nothing supplies a value", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [{ oid: APPLICATION_POLICIES_OID, critical: true }],
      rules: [{ oid: APPLICATION_POLICIES_OID, allowed: ["*"], critical: CertExtensionCriticality.CRITICAL }]
    });

    expect(errors).toEqual([]);
    expect(extensions).toEqual([]);
  });

  it.each([APPLICATION_POLICIES_OID, CUSTOM_EXTENSION_PRESET_OIDS.TLS_FEATURE])(
    "refuses a request that marks preset %s critical without a value",
    (oid) => {
      const { extensions, errors } = resolveCustomExtensions({
        rules: null,
        requestExtensions: [{ oid, critical: true }]
      });

      expect(extensions).toEqual([]);
      expect(errors).toEqual([
        `Custom extension '${oid}' is always emitted as non-critical, so its criticality cannot be set.`
      ]);
    }
  );

  it("refuses a profile saved critical under an old pin once a request supplies a value", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [{ oid: APPLICATION_POLICIES_OID, critical: true }],
      rules: [{ oid: APPLICATION_POLICIES_OID, allowed: ["*"] }],
      requestExtensions: [{ oid: APPLICATION_POLICIES_OID, value: DOMAIN_CONTROLLER_POLICIES }]
    });

    expect(errors).toEqual([
      `Custom extension '${APPLICATION_POLICIES_OID}' is always emitted as non-critical, so its criticality cannot be set.`
    ]);
  });

  it("accepts a policy rule that pins application policies non-critical", () => {
    const { extensions, errors } = resolveCustomExtensions({
      rules: [{ oid: APPLICATION_POLICIES_OID, allowed: ["*"], critical: CertExtensionCriticality.NOT_CRITICAL }],
      requestExtensions: [{ oid: APPLICATION_POLICIES_OID, value: DOMAIN_CONTROLLER_POLICIES }]
    });

    expect(errors).toEqual([]);
    expect(extensions).toHaveLength(1);
  });

  it("refuses a profile default saved as text before the preset existed", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [{ oid: APPLICATION_POLICIES_OID, value: DOMAIN_CONTROLLER_POLICIES_DER }],
      rules: null
    });

    expect(errors).toEqual([`Custom extension '${APPLICATION_POLICIES_OID}' value is invalid. ${MALFORMED}`]);
  });

  describe("application policies rules check each OID on its own", () => {
    const KDC = "1.3.6.1.5.2.3.5";
    const SMART_CARD = "1.3.6.1.4.1.311.20.2.2";
    const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
    const CLIENT_AUTH = "1.3.6.1.5.5.7.3.2";
    const CODE_SIGNING = "1.3.6.1.5.5.7.3.3";
    const reordered = [SMART_CARD, KDC, CLIENT_AUTH, SERVER_AUTH].join(",");

    const errorsFor = (rule: Omit<TCustomExtensionRule, "oid">, value: string) =>
      resolveCustomExtensions({
        rules: [{ oid: APPLICATION_POLICIES_OID, ...rule }],
        requestExtensions: [{ oid: APPLICATION_POLICIES_OID, value }]
      }).errors;

    it("accepts a list whose every OID is allowed, in any order", () => {
      const rule = { allowed: [KDC, SMART_CARD, SERVER_AUTH, CLIENT_AUTH] };

      expect(errorsFor(rule, DOMAIN_CONTROLLER_POLICIES)).toEqual([]);
      expect(errorsFor(rule, reordered)).toEqual([]);
      expect(errorsFor(rule, SERVER_AUTH)).toEqual([]);
    });

    it("refuses a list with an OID the rule does not allow", () => {
      expect(errorsFor({ allowed: [SERVER_AUTH, CLIENT_AUTH] }, `${SERVER_AUTH},${CODE_SIGNING}`)).toEqual([
        `Custom extension '${APPLICATION_POLICIES_OID}' lists '${CODE_SIGNING}', which this policy does not allow. Allowed values: '${SERVER_AUTH}', '${CLIENT_AUTH}'`
      ]);
    });

    it("refuses a list that leaves out a required OID, and accepts it anywhere in the list", () => {
      expect(errorsFor({ required: [KDC], allowed: ["*"] }, `${SERVER_AUTH},${CLIENT_AUTH}`)).toContain(
        `Custom extension '${APPLICATION_POLICIES_OID}' does not list '${KDC}', which this policy requires.`
      );
      expect(errorsFor({ required: [KDC], allowed: ["*"] }, reordered)).toEqual([]);
    });

    it("limits the list to the required OIDs when the rule allows nothing else", () => {
      expect(errorsFor({ required: [KDC] }, KDC)).toEqual([]);
      expect(errorsFor({ required: [KDC] }, `${KDC},${SERVER_AUTH}`)).toContain(
        `Custom extension '${APPLICATION_POLICIES_OID}' lists '${SERVER_AUTH}', which this policy does not allow. Allowed values: '${KDC}'`
      );
    });

    it("refuses a list with a denied OID even when it sits among allowed ones", () => {
      expect(errorsFor({ denied: [SMART_CARD] }, DOMAIN_CONTROLLER_POLICIES)).toEqual([
        `Custom extension '${APPLICATION_POLICIES_OID}' lists '${SMART_CARD}', which this policy denies. Denied values: '${SMART_CARD}'`
      ]);
      expect(errorsFor({ denied: [SMART_CARD] }, `${SERVER_AUTH},${CLIENT_AUTH}`)).toEqual([]);
    });

    it.each([
      ["denied", { denied: [`${SERVER_AUTH},${CLIENT_AUTH}`] }],
      ["allowed", { allowed: [`${SERVER_AUTH},${CLIENT_AUTH}`] }],
      ["required", { required: [`${SERVER_AUTH},${CLIENT_AUTH}`] }]
    ])("refuses a request under a %s entry saved with several OIDs", (_, rule) => {
      expect(errorsFor(rule, `${SERVER_AUTH},${CLIENT_AUTH}`)).toEqual([
        `This policy's rule for custom extension '${APPLICATION_POLICIES_OID}' lists '${SERVER_AUTH},${CLIENT_AUTH}', but each entry must be a single OID. Edit the policy so each entry is one OID, then save it.`
      ]);
    });

    it("asks for a policy edit, not the stale entry, when a request leaves out a required extension", () => {
      const { errors } = resolveCustomExtensions({
        rules: [{ oid: APPLICATION_POLICIES_OID, required: [`${SERVER_AUTH},${CLIENT_AUTH}`] }]
      });

      expect(errors).toEqual([
        `This policy's rule for custom extension '${APPLICATION_POLICIES_OID}' lists '${SERVER_AUTH},${CLIENT_AUTH}', but each entry must be a single OID. Edit the policy so each entry is one OID, then save it.`
      ]);
    });

    it("accepts any list under an asterisk", () => {
      expect(errorsFor({ allowed: ["*"] }, reordered)).toEqual([]);
    });

    it("names the required OIDs when the extension is missing", () => {
      const { errors } = resolveCustomExtensions({
        rules: [{ oid: APPLICATION_POLICIES_OID, required: [KDC, SMART_CARD] }]
      });

      expect(errors).toEqual([
        `This policy requires custom extension '${APPLICATION_POLICIES_OID}' listing '${KDC}', '${SMART_CARD}'. Supply it on the request.`
      ]);
    });
  });
});

describe("describeCustomExtensionValue", () => {
  it("returns null rather than throwing on undecodable bytes", () => {
    expect(describeCustomExtensionValue(SID_OID, Buffer.from("not der at all").toString("base64"))).toBeNull();
  });

  it("returns null when the bytes decode but do not re-encode identically", () => {
    expect(describeCustomExtensionValue(SID_OID, Buffer.from("30030201ff", "hex").toString("base64"))).toBeNull();
  });

  it("round-trips the text an unknown OID was given", () => {
    expect(describeCustomExtensionValue(CUSTOM_OID, encodeCustomExtensionValue(CUSTOM_OID, "ops-prod"))).toBe(
      "ops-prod"
    );
  });
});

describe("resolveCustomExtensions with extensions the issuer adds", () => {
  const COMPUTER_SID = "S-1-5-21-1111111111-2222222222-3333333333-1105";
  const issuerAdded = (oid: string, value: string) => ({
    oid,
    critical: false,
    value: encodeCustomExtensionValue(oid, value),
    issuerAdded: true
  });
  const sidExtension = issuerAdded(SID_OID, COMPUTER_SID);

  it("satisfies a required rule with the issuer's value and returns it in the extensions to sign", () => {
    const rules = [{ oid: SID_OID, required: ["S-1-5-21-1111111111-2222222222-3333333333-*"] }];

    expect(resolveCustomExtensions({ rules }).errors).toEqual([
      expect.stringContaining(`This policy requires custom extension '${SID_OID}'`)
    ]);
    const { errors, extensions } = resolveCustomExtensions({ rules, issuerAddedExtensions: [sidExtension] });
    expect(errors).toEqual([]);
    expect(extensions).toEqual([sidExtension]);
  });

  it("refuses a computer SID the policy denies", () => {
    const { errors } = resolveCustomExtensions({
      rules: [{ oid: SID_OID, denied: [COMPUTER_SID] }],
      issuerAddedExtensions: [sidExtension]
    });

    expect(errors).toEqual([expect.stringMatching(/is denied by this policy/)]);
  });

  it("refuses a computer SID outside the domain the policy requires", () => {
    const { errors } = resolveCustomExtensions({
      rules: [{ oid: SID_OID, required: ["S-1-5-21-9999999999-*"] }],
      issuerAddedExtensions: [sidExtension]
    });

    expect(errors).toEqual([expect.stringMatching(/does not match any value required by this policy/)]);
  });

  it("checks the issuer's values even when required values are not enforced", () => {
    const { errors } = resolveCustomExtensions({
      rules: [{ oid: SID_OID, denied: [COMPUTER_SID] }],
      issuerAddedExtensions: [sidExtension],
      skipRequired: true
    });

    expect(errors).toEqual([expect.stringMatching(/is denied by this policy/)]);
  });

  it("adds the extensions when the policy does not restrict custom extensions", () => {
    expect(resolveCustomExtensions({ rules: undefined, issuerAddedExtensions: [sidExtension] })).toEqual({
      errors: [],
      extensions: [sidExtension]
    });
  });

  it("refuses an extension the issuer adds when the policy restricts custom extensions without allowing it", () => {
    const { errors } = resolveCustomExtensions({
      rules: [{ oid: "1.2.3.4", allowed: ["*"] }],
      issuerAddedExtensions: [sidExtension]
    });

    expect(errors).toEqual([expect.stringContaining(`Add a rule for '${SID_OID}' to the policy.`)]);
  });

  it("holds the template information to the policy's rule like any other extension", () => {
    const templateInfo = issuerAdded(TEMPLATE_INFO_OID, "1.3.6.1.4.1.99999.1.2.3:100.0");

    expect(
      resolveCustomExtensions({
        rules: [{ oid: TEMPLATE_INFO_OID, required: ["Machine"] }],
        issuerAddedExtensions: [templateInfo]
      }).errors
    ).toEqual([expect.stringMatching(/does not match any value required by this policy/)]);
    expect(
      resolveCustomExtensions({
        rules: [{ oid: TEMPLATE_INFO_OID, allowed: ["*"] }],
        issuerAddedExtensions: [templateInfo]
      })
    ).toEqual({ errors: [], extensions: [templateInfo] });
  });

  it("names what a restricting policy must change for Microsoft Autoenrollment", () => {
    expect(findMicrosoftAutoenrollmentRuleProblems(null)).toEqual([]);
    expect(
      findMicrosoftAutoenrollmentRuleProblems([
        { oid: SID_OID, allowed: ["*"] },
        { oid: TEMPLATE_INFO_OID, allowed: ["*"] }
      ])
    ).toEqual([]);
    expect(findMicrosoftAutoenrollmentRuleProblems([{ oid: SID_OID, allowed: ["*"] }])).toEqual([
      `Allow ${TEMPLATE_INFO_OID} in the policy's custom extension rules.`
    ]);
    expect(
      findMicrosoftAutoenrollmentRuleProblems([
        { oid: SID_OID, denied: ["*"] },
        { oid: TEMPLATE_INFO_OID, required: ["1.3.6.1.4.1.311.21.8.1:100.0"] }
      ])
    ).toEqual([expect.stringContaining("denies every value"), expect.stringContaining("must allow any value (*)")]);
    expect(
      findMicrosoftAutoenrollmentRuleProblems([
        { oid: SID_OID, denied: ["S-1-*"] },
        { oid: TEMPLATE_INFO_OID, required: ["*"] }
      ])
    ).toEqual([expect.stringContaining("denies every value")]);
    expect(
      findMicrosoftAutoenrollmentRuleProblems([
        { oid: SID_OID, required: ["S-1-5-21-1111111111-2222222222-3333333333-*"] },
        { oid: TEMPLATE_INFO_OID, allowed: ["*"] }
      ])
    ).toEqual([]);
    expect(
      findMicrosoftAutoenrollmentRuleProblems([
        { oid: SID_OID, denied: ["S-1-5-21-*-1000"] },
        { oid: TEMPLATE_INFO_OID, allowed: ["*"], denied: ["1.3.6.1.4.1.99999*"] }
      ])
    ).toEqual([expect.stringContaining("must allow any value (*)")]);
    expect(
      findMicrosoftAutoenrollmentRuleProblems([
        { oid: SID_OID, allowed: ["*"] },
        { oid: TEMPLATE_INFO_OID, allowed: ["1.3.6.1.4.1.311.21.8.1.1:100.0", "1.2.3:101.7"] }
      ])
    ).toEqual([expect.stringContaining("must allow any value (*)")]);
    expect(
      findMicrosoftAutoenrollmentRuleProblems([
        { oid: SID_OID, allowed: ["**"] },
        { oid: TEMPLATE_INFO_OID, required: ["**"] }
      ])
    ).toEqual([]);
  });

  it("signs the issuer's copy once when the profile declares the same extension", () => {
    const { errors, extensions } = resolveCustomExtensions({
      declarations: [{ oid: SID_OID, value: "S-1-5-21-1111111111-2222222222-3333333333-500" }],
      rules: undefined,
      issuerAddedExtensions: [sidExtension]
    });

    expect(errors).toEqual([]);
    expect(extensions).toEqual([sidExtension]);
  });
});

describe("resolveCustomExtensions", () => {
  const declareSid = { oid: SID_OID, value: SID };

  it("emits a declared value when the policy is unconstrained", () => {
    const { extensions, errors } = resolveCustomExtensions({ declarations: [declareSid], rules: undefined });

    expect(errors).toEqual([]);
    expect(extensions).toHaveLength(1);
    expect(extensions[0]).toMatchObject({
      oid: SID_OID,
      critical: false
    });
  });

  it("refuses a request extension whose value could not be decoded when the policy restricts OIDs", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [],
      rules: [{ oid: SID_OID, allowed: ["*"] }],
      requestExtensions: [{ oid: OPAQUE_OID, critical: false }]
    });

    expect(errors).toEqual([`Custom extension '${OPAQUE_OID}' is not allowed by this policy.`]);
  });

  it("lets an undecodable request extension through when the policy restricts nothing", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [],
      rules: null,
      requestExtensions: [{ oid: OPAQUE_OID, critical: false }]
    });

    expect(errors).toEqual([]);
    expect(extensions).toEqual([]);
  });

  it("resolves only what the request carries when no profile declarations are supplied", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: undefined,
      rules: null,
      requestExtensions: [{ oid: SID_OID, value: SID, critical: false }]
    });

    expect(errors).toEqual([]);
    expect(extensions.map((extension) => extension.oid)).toEqual([SID_OID]);
  });

  it("treats a null rule list as unconstrained, matching an unset jsonb column", () => {
    const { errors } = resolveCustomExtensions({ declarations: [declareSid], rules: null });

    expect(errors).toEqual([]);
  });

  it.each([
    ["a profile default", { declarations: [declareSid] }],
    ["a request", { declarations: [], requestExtensions: [{ oid: SID_OID, value: SID }] }]
  ])("denies %s when the rule list is empty", (_label, input) => {
    const { extensions, errors } = resolveCustomExtensions({ ...input, rules: [] });

    expect(extensions).toEqual([]);
    expect(errors).toEqual([`Custom extension '${SID_OID}' is not allowed by this policy.`]);
  });

  it("denies an OID that no rule mentions", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [declareSid],
      rules: [{ oid: TEMPLATE_NAME_OID, allowed: ["*"] }]
    });

    expect(errors).toEqual([`Custom extension '${SID_OID}' is not allowed by this policy.`]);
  });

  it("lets a request value override the declared default", () => {
    const override = "S-1-5-21-1004336348-1177238915-682003330-9999";
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [declareSid],
      rules: [{ oid: SID_OID, allowed: ["*"] }],
      requestExtensions: [{ oid: SID_OID, value: override }]
    });

    expect(errors).toEqual([]);
    expect(describeCustomExtensionValue(SID_OID, extensions[0].value)).toBe(override);
  });

  it("emits nothing when neither the profile nor the request supplies a value", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [{ oid: SID_OID }],
      rules: [{ oid: SID_OID, allowed: ["*"] }]
    });

    expect(extensions).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("rejects a request SID from a different AD domain, which is the case this model exists for", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [{ oid: SID_OID }],
      rules: [{ oid: SID_OID, required: ["S-1-5-21-1004336348-1177238915-682003330-*"] }],
      requestExtensions: [{ oid: SID_OID, value: "S-1-5-21-999-888-777-1103" }]
    });

    expect(errors[0]).toContain("does not match any value required by this policy");
  });

  it("quotes the required values when a required extension is missing", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [],
      rules: [{ oid: SID_OID, required: ["release.", "a,b"] }]
    });

    expect(errors[0]).toBe(
      `This policy requires custom extension '${SID_OID}' matching one of: 'release.', 'a,b'. Supply it on the request.`
    );
  });

  it("accepts a request SID inside the allowed AD domain", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [{ oid: SID_OID }],
      rules: [{ oid: SID_OID, required: ["S-1-5-21-1004336348-1177238915-682003330-*"] }],
      requestExtensions: [{ oid: SID_OID, value: SID }]
    });

    expect(errors).toEqual([]);
    expect(extensions).toHaveLength(1);
  });

  it("accepts a SID from either of two AD domains, which one pattern per OID could not express", () => {
    const rules = [
      {
        oid: SID_OID,
        allowed: ["S-1-5-21-1004336348-1177238915-682003330-*", "S-1-5-21-9-8-7-*"]
      }
    ];

    const first = resolveCustomExtensions({
      declarations: [{ oid: SID_OID }],
      rules,
      requestExtensions: [{ oid: SID_OID, value: SID }]
    });
    expect(first.errors).toEqual([]);
    expect(first.extensions).toHaveLength(1);

    const second = resolveCustomExtensions({
      declarations: [{ oid: SID_OID }],
      rules,
      requestExtensions: [{ oid: SID_OID, value: "S-1-5-21-9-8-7-1103" }]
    });
    expect(second.errors).toEqual([]);
    expect(second.extensions).toHaveLength(1);

    const outside = resolveCustomExtensions({
      declarations: [{ oid: SID_OID }],
      rules,
      requestExtensions: [{ oid: SID_OID, value: "S-1-5-21-111-222-333-1103" }]
    });
    expect(outside.errors[0]).toContain("is not allowed by this policy");
  });

  it("rejects a denied value even when an allowed pattern also matches it", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [{ oid: SID_OID }],
      rules: [{ oid: SID_OID, allowed: ["S-1-5-21-*"], denied: ["S-1-5-21-*-500"] }],
      requestExtensions: [{ oid: SID_OID, value: "S-1-5-21-1-2-3-500" }]
    });

    expect(errors[0]).toContain("is denied by this policy");
  });

  it("exempts a value that satisfies a required pattern from the allow list, as SAN rules do", () => {
    const { errors, extensions } = resolveCustomExtensions({
      declarations: [{ oid: SID_OID }],
      rules: [{ oid: SID_OID, allowed: ["S-1-5-21-9-*"], required: ["S-1-5-21-1004336348-*"] }],
      requestExtensions: [{ oid: SID_OID, value: SID }]
    });

    expect(errors).toEqual([]);
    expect(extensions).toHaveLength(1);
  });

  it("honours denied patterns", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [{ oid: SID_OID }],
      rules: [{ oid: SID_OID, denied: ["S-1-5-21-*-500"] }],
      requestExtensions: [{ oid: SID_OID, value: "S-1-5-21-1004336348-1177238915-682003330-500" }]
    });

    expect(errors[0]).toContain("is denied by this policy");
  });

  it("quotes literal rule values so a trailing period survives a combined policy error", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [{ oid: TEMPLATE_NAME_OID }],
      rules: [{ oid: TEMPLATE_NAME_OID, allowed: ["release."] }],
      requestExtensions: [{ oid: TEMPLATE_NAME_OID, value: "draft" }]
    });

    expect(joinPolicyViolations([...errors, "Another violation"])).toContain("Allowed values: 'release.';");
  });

  it("reports a required rule that nothing satisfies, and respects skipRequired", () => {
    const rules = [{ oid: SID_OID, required: ["S-1-5-21-*"] }];

    expect(resolveCustomExtensions({ declarations: [], rules }).errors).toHaveLength(1);
    expect(resolveCustomExtensions({ declarations: [], rules, skipRequired: true }).errors).toEqual([]);
  });

  it("emits a request extension the profile never declared when the policy is unrestricted", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [],
      rules: undefined,
      requestExtensions: [{ oid: CUSTOM_OID, value: "ops-prod" }]
    });

    expect(errors).toEqual([]);
    expect(extensions).toEqual([
      {
        oid: CUSTOM_OID,
        critical: false,
        value: encodeCustomExtensionValue(CUSTOM_OID, "ops-prod"),
        displayValue: "ops-prod"
      }
    ]);
  });

  it("refuses a request extension the policy does not list, declared or not", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [],
      rules: [{ oid: SID_OID, allowed: ["*"] }],
      requestExtensions: [{ oid: CUSTOM_OID, value: "BQA=" }]
    });

    expect(extensions).toEqual([]);
    expect(errors[0]).toContain("is not allowed by this policy");
  });

  it("refuses a reserved OID a request tries to smuggle past an unrestricted policy", () => {
    const { errors } = resolveCustomExtensions({
      declarations: [],
      rules: undefined,
      requestExtensions: [{ oid: "2.5.29.17", value: "BQA=" }]
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("2.5.29.17");
  });

  it("lets the request set criticality when the policy leaves it undefined", () => {
    const value = Buffer.from("0500", "hex").toString("base64");
    const { extensions } = resolveCustomExtensions({
      declarations: [{ oid: CUSTOM_OID, value, critical: false }],
      rules: [{ oid: CUSTOM_OID, allowed: ["*"] }],
      requestExtensions: [{ oid: CUSTOM_OID, critical: true }]
    });

    expect(extensions[0]).toMatchObject({ critical: true });
  });

  it("rejects a request criticality that contradicts a pinned policy", () => {
    const value = Buffer.from("0500", "hex").toString("base64");
    const { errors } = resolveCustomExtensions({
      declarations: [{ oid: CUSTOM_OID, value }],
      rules: [{ oid: CUSTOM_OID, allowed: ["*"], critical: CertExtensionCriticality.CRITICAL }],
      requestExtensions: [{ oid: CUSTOM_OID, critical: false }]
    });

    expect(errors).toEqual([
      `Custom extension '${CUSTOM_OID}' must be emitted as critical by this policy, so its criticality cannot be set.`
    ]);
  });

  it("keeps a preset's criticality when the request does not contest it", () => {
    const { extensions } = resolveCustomExtensions({
      declarations: [declareSid],
      rules: [{ oid: SID_OID, allowed: ["*"] }],
      requestExtensions: [{ oid: SID_OID }]
    });

    expect(extensions[0]).toMatchObject({ critical: false });
  });

  it("rejects a request that contests a preset's criticality", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [declareSid],
      rules: [{ oid: SID_OID, allowed: ["*"] }],
      requestExtensions: [{ oid: SID_OID, critical: true }]
    });

    expect(extensions).toHaveLength(0);
    expect(errors[0]).toContain("always emitted as non-critical");
  });

  it("denies a value the policy denies", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [{ oid: CUSTOM_OID, value: "ops-prod" }],
      rules: [{ oid: CUSTOM_OID, denied: ["ops-prod"] }]
    });

    expect(extensions).toHaveLength(0);
    expect(errors[0]).toContain("is denied by this policy");
  });

  it.each([
    ["Machine", 1, 0],
    ["MACHINE", 0, 1]
  ])("matching %s against an allowed pattern of Machine", (requested, emitted, failures) => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [{ oid: TEMPLATE_NAME_OID }],
      rules: [{ oid: TEMPLATE_NAME_OID, allowed: ["Machine"] }],
      requestExtensions: [{ oid: TEMPLATE_NAME_OID, value: requested }]
    });

    expect(extensions).toHaveLength(emitted);
    expect(errors).toHaveLength(failures);
  });

  it("rejects a template name that is empty or outside the basic multilingual plane", () => {
    expect(resolveCustomExtensions({ declarations: [{ oid: TEMPLATE_NAME_OID, value: "" }] }).errors[0]).toContain(
      "Value must be a certificate template name"
    );
    expect(
      resolveCustomExtensions({ declarations: [{ oid: TEMPLATE_NAME_OID, value: "Ma\u{1F600}ne" }] }).errors[0]
    ).toContain("basic multilingual plane");
  });

  it("carries every stored extension forward for a renewal, as the subject alternative names are", () => {
    const stored = [
      { oid: CUSTOM_OID, critical: false, value: encodeCustomExtensionValue(CUSTOM_OID, "ops-prod") },
      { oid: SID_OID, critical: false, value: encodeCustomExtensionValue(SID_OID, SID) }
    ];

    expect(toRequestCustomExtensions(stored).map((entry) => entry.oid)).toEqual([CUSTOM_OID, SID_OID]);
  });

  it("accepts no value it cannot read back, so a renewal can always reissue what a user asked for", () => {
    const candidates = [
      "ops-prod",
      "a".repeat(200),
      "h\u00e9llo",
      "  ",
      "0",
      "*",
      "a,b",
      "5",
      "S-1-5-21-1-2-3-4",
      "WebServer"
    ];

    for (const oid of ["1.3.6.1.4.1.99001.7", ...Object.keys(CUSTOM_EXTENSION_PRESETS_BY_OID)]) {
      for (const candidate of candidates) {
        if (validateCustomExtensionValue(oid, candidate) !== null) continue;
        const stored = encodeCustomExtensionValue(oid, candidate);
        expect(
          describeCustomExtensionValue(oid, stored),
          `${oid} accepted '${candidate}' but cannot read it back`
        ).not.toBeNull();
      }
    }
  });

  it("omits an extension whose stored value cannot be read back", () => {
    const stored = [{ oid: SID_OID, critical: false, value: Buffer.from([0x05, 0x00]).toString("base64") }];

    expect(toRequestCustomExtensions(stored)).toEqual([]);
  });

  it("keeps the profile default and the request's own OID side by side", () => {
    const { extensions, errors } = resolveCustomExtensions({
      declarations: [declareSid],
      rules: null,
      requestExtensions: [{ oid: CUSTOM_OID, value: "BQA=" }]
    });

    expect(errors).toEqual([]);
    expect(extensions.map((entry) => entry.oid)).toEqual([SID_OID, CUSTOM_OID]);
  });

  it("orders output by OID so identical requests produce identical certificates", () => {
    const value = Buffer.from("0500", "hex").toString("base64");
    const { extensions } = resolveCustomExtensions({
      declarations: [
        { oid: TEMPLATE_NAME_OID, value: "Machine" },
        { oid: CUSTOM_OID, value },
        { oid: SID_OID, value: SID }
      ],
      rules: undefined
    });

    expect(extensions.map((extension) => extension.oid)).toEqual([TEMPLATE_NAME_OID, SID_OID, CUSTOM_OID]);
  });
});

describe("resolveCustomExtensions on the profile-save path", () => {
  const save = (declarations: TProfileCustomExtension[], rules?: TCustomExtensionRule[]) =>
    resolveCustomExtensions({ declarations, rules, skipRequired: true }).errors;

  it("rejects a declared value the policy forbids", () => {
    const errors = save(
      [{ oid: TEMPLATE_NAME_OID, value: "User" }],
      [{ oid: TEMPLATE_NAME_OID, allowed: ["Machine"] }]
    );

    expect(errors[0]).toContain("is not allowed by this policy");
  });

  it("rejects a criticality that disagrees with a preset", () => {
    expect(save([{ oid: SID_OID, value: SID, critical: true }])[0]).toContain("always emitted as non-critical");
  });

  it("rejects a criticality that disagrees with the policy even with no value", () => {
    const errors = save(
      [{ oid: CUSTOM_OID, critical: false }],
      [{ oid: CUSTOM_OID, allowed: ["*"], critical: CertExtensionCriticality.CRITICAL }]
    );

    expect(errors[0]).toContain("must be emitted as critical");
  });

  it("does not ask the profile to satisfy a required rule", () => {
    expect(save([], [{ oid: CUSTOM_OID, required: ["BQA="] }])).toHaveLength(0);
  });
});

describe("findPresetCriticalityError", () => {
  it("refuses a preset declared with the opposite criticality and no value", () => {
    expect(findPresetCriticalityError({ oid: APPLICATION_POLICIES_OID, critical: true })).toBe(
      `Custom extension '${APPLICATION_POLICIES_OID}' is always emitted as non-critical, so its criticality cannot be set.`
    );
  });

  it("accepts a preset declared with its own criticality or none", () => {
    expect(findPresetCriticalityError({ oid: APPLICATION_POLICIES_OID, critical: false })).toBeNull();
    expect(findPresetCriticalityError({ oid: APPLICATION_POLICIES_OID })).toBeNull();
  });

  it("ignores extensions that are not presets", () => {
    expect(findPresetCriticalityError({ oid: CUSTOM_OID, critical: true })).toBeNull();
  });
});

describe("appendCustomExtensions", () => {
  it("appends resolved extensions", () => {
    const extensions: x509.Extension[] = [];
    appendCustomExtensions(extensions, [
      { oid: SID_OID, critical: false, value: encodeCustomExtensionValue(SID_OID, SID) }
    ]);

    expect(extensions).toHaveLength(1);
    expect(extensions[0].type).toBe(SID_OID);
  });

  it("throws when the OID collides with an extension already on the certificate", () => {
    const extensions: x509.Extension[] = [new x509.BasicConstraintsExtension(false)];

    expect(() => appendCustomExtensions(extensions, [{ oid: "2.5.29.19", critical: false, value: "MAA=" }])).toThrow(
      /collides with an extension this certificate authority manages/
    );
  });
});

describe("parseCustomExtensionsFromCertificate", () => {
  it("returns an empty list for bytes that are not a certificate", () => {
    expect(parseCustomExtensionsFromCertificate(Buffer.from("not a certificate"))).toEqual([]);
  });
});

describe("findCsrCustomExtensionMismatch", () => {
  const CSR_OID = "1.3.6.1.4.1.77777.99";
  const der = Buffer.from(new asn1js.Utf8String({ value: "v1" }).toBER(false));
  const value = der.toString("base64");

  const csrWith = async (extensions: x509.Extension[]) => {
    const keys = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"]
    );
    return x509.Pkcs10CertificateRequestGenerator.create({
      name: "CN=mismatch-test",
      keys,
      signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      extensions
    });
  };

  it("accepts a request carrying the resolved value and criticality", async () => {
    const csr = await csrWith([new x509.Extension(CSR_OID, false, der)]);

    expect(findCsrCustomExtensionMismatch(csr, [{ oid: CSR_OID, value, critical: false }])).toBeNull();
  });

  it("reports an extension the request omits", async () => {
    const csr = await csrWith([]);

    expect(findCsrCustomExtensionMismatch(csr, [{ oid: CSR_OID, value, critical: false }])).toEqual({
      oid: CSR_OID,
      reason: "missing"
    });
  });

  it("reports a request whose value differs from the resolved one", async () => {
    const other = Buffer.from(new asn1js.Utf8String({ value: "v2" }).toBER(false));
    const csr = await csrWith([new x509.Extension(CSR_OID, false, other)]);

    expect(findCsrCustomExtensionMismatch(csr, [{ oid: CSR_OID, value, critical: false }])).toEqual({
      oid: CSR_OID,
      reason: "value"
    });
  });

  it("reports a request whose criticality contradicts the resolved one, since the CA gets it unchanged", async () => {
    const csr = await csrWith([new x509.Extension(CSR_OID, false, der)]);

    expect(findCsrCustomExtensionMismatch(csr, [{ oid: CSR_OID, value, critical: true }])).toEqual({
      oid: CSR_OID,
      reason: "criticality"
    });
  });

  it("accepts anything when the policy resolved no extensions", async () => {
    const csr = await csrWith([new x509.Extension(CSR_OID, true, der)]);

    expect(findCsrCustomExtensionMismatch(csr, [])).toBeNull();
    expect(findCsrCustomExtensionMismatch(csr, undefined)).toBeNull();
  });
});

describe("findUnsatisfiedCustomExtensionOids", () => {
  const certificateWith = async (oids: string[]) => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01",
      name: "CN=drop-test",
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2027-01-01"),
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      extensions: oids.map((oid) => new x509.Extension(oid, false, Buffer.from("BQA=", "base64")))
    });
    return Buffer.from(cert.rawData);
  };

  const resolved = (oids: string[]) =>
    oids.map((oid) => ({
      oid,
      value: "BQA=",
      critical: false
    }));

  it("names the declared OIDs the issuer left off the certificate", async () => {
    const der = await certificateWith([CUSTOM_OID]);
    expect(findUnsatisfiedCustomExtensionOids(der, resolved([CUSTOM_OID, SID_OID]))).toEqual([SID_OID]);
  });

  it("returns nothing when every declared OID is present", async () => {
    const der = await certificateWith([CUSTOM_OID, SID_OID]);
    expect(findUnsatisfiedCustomExtensionOids(der, resolved([CUSTOM_OID, SID_OID]))).toEqual([]);
  });

  it("returns nothing when the profile declared none, even for an unreadable certificate", () => {
    expect(findUnsatisfiedCustomExtensionOids(Buffer.from("not a certificate"), [])).toEqual([]);
    expect(findUnsatisfiedCustomExtensionOids(Buffer.from("not a certificate"), undefined)).toEqual([]);
  });

  it("names an OID the issuer replaced the value of", async () => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01",
      name: "CN=drop-test",
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2027-01-01"),
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      extensions: [new x509.Extension(CUSTOM_OID, false, Buffer.from("BQE=", "base64"))]
    });
    expect(findUnsatisfiedCustomExtensionOids(Buffer.from(cert.rawData), resolved([CUSTOM_OID]))).toEqual([CUSTOM_OID]);
  });

  it("names an OID the issuer emitted with the wrong criticality", async () => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01",
      name: "CN=drop-test",
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2027-01-01"),
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      extensions: [new x509.Extension(CUSTOM_OID, true, Buffer.from("BQA=", "base64"))]
    });
    expect(findUnsatisfiedCustomExtensionOids(Buffer.from(cert.rawData), resolved([CUSTOM_OID]))).toEqual([CUSTOM_OID]);
  });

  it("reports every declared OID when the certificate cannot be parsed at all", async () => {
    expect(findUnsatisfiedCustomExtensionOids(Buffer.from("not a certificate"), resolved([CUSTOM_OID]))).toEqual([
      CUSTOM_OID
    ]);
  });
});

describe("preset registry", () => {
  it("round-trips every preset through encode and describe", () => {
    const samples: Record<string, string> = {
      "1.3.6.1.5.5.7.1.24": "5",
      [SID_OID]: SID,
      [TEMPLATE_NAME_OID]: "Machine",
      [TEMPLATE_INFO_OID]: "1.3.6.1.4.1.311.21.8.1.2:100.3",
      [APPLICATION_POLICIES_OID]: DOMAIN_CONTROLLER_POLICIES
    };

    Object.keys(CUSTOM_EXTENSION_PRESETS_BY_OID).forEach((oid) => {
      const sample = samples[oid];
      expect(sample, `add a sample value for ${oid}`).toBeDefined();
      expect(validateCustomExtensionValue(oid, sample)).toBeNull();
      expect(describeCustomExtensionValue(oid, encodeCustomExtensionValue(oid, sample))).toBe(sample);
    });
  });
});

describe("toRequestCustomExtensions", () => {
  it("never carries an extension the upstream CA added of its own accord", () => {
    const stored = [
      { oid: OPAQUE_OID, critical: false, value: "BAIAQg==", issuerAdded: true },
      { oid: CUSTOM_OID, critical: false, value: encodeCustomExtensionValue(CUSTOM_OID, "ops-prod") }
    ];

    expect(toRequestCustomExtensions(stored).map((entry) => entry.oid)).toEqual([CUSTOM_OID]);
  });

  // Certificates stored before the flag existed rely on the OID list alone.
  it.each([
    [SCT_LIST_OID, "signed certificate timestamps"],
    ["1.3.6.1.4.1.11129.2.4.3", "precertificate poison"],
    ["1.3.101.75", "certificate transparency information"],
    ["1.3.6.1.4.1.311.21.1", "ADCS certification authority version"],
    ["1.3.6.1.4.1.311.21.2", "ADCS previous certification authority certificate hash"]
  ])("never copies %s (%s) from one certificate to the next", (oid) => {
    expect(toRequestCustomExtensions([{ oid, critical: false, value: "BQA=" }])).toEqual([]);
  });

  // toRequestCustomExtensions throws on a non-text value, so the filter has to run before it.
  it("does not throw on a binary issuer-written value that a plain reissue would refuse", () => {
    const stored = [
      { oid: SCT_LIST_OID, critical: false, value: Buffer.from([0x04, 0x02, 0x00, 0x42]).toString("base64") }
    ];

    expect(toRequestCustomExtensions(stored)).toEqual([]);
  });
});

// This used to fail renewal with the very error this change removes.
describe("parseImportedCustomExtensions", () => {
  it("invents no provenance, and a renewal drops what it cannot express rather than refusing", async () => {
    const qcStatements = Buffer.from([0x30, 0x08, 0x30, 0x06, 0x06, 0x04, 0x00, 0x8e, 0x46, 0x01]);
    const certificate = await buildCertificateWithExtension("1.3.6.1.5.5.7.1.3", qcStatements);

    const stored = parseImportedCustomExtensions(certificate);

    expect(stored).toEqual([{ oid: "1.3.6.1.5.5.7.1.3", critical: false, value: qcStatements.toString("base64") }]);
    expect(toRequestCustomExtensions(stored)).toEqual([]);
  });

  // Dropping must-staple would hand back a renewed certificate with a weaker security posture than
  // the one it replaces, so TLS Feature has a preset and round-trips.
  it("carries must-staple rather than dropping it", () => {
    const mustStaple = [{ oid: "1.3.6.1.5.5.7.1.24", critical: false, value: "MAMCAQU=" }];

    expect(toRequestCustomExtensions(mustStaple)).toEqual([{ oid: "1.3.6.1.5.5.7.1.24", value: "5", critical: false }]);
    expect(toRequestCustomExtensions([{ ...mustStaple[0], issuerAdded: true }])).toEqual([]);
  });

  it("keeps a readable extension an import carried, since nothing says the issuer wrote it", async () => {
    const certificate = await buildCertificateWithExtension(
      CUSTOM_OID,
      Buffer.from(encodeCustomExtensionValue(CUSTOM_OID, "retain-me"), "base64")
    );

    expect(toRequestCustomExtensions(parseImportedCustomExtensions(certificate))).toEqual([
      { oid: CUSTOM_OID, value: "retain-me", critical: false }
    ]);
  });
});

describe("parseExternallyIssuedCustomExtensions", () => {
  it("flags an extension the upstream CA added and leaves a requested one unmarked", async () => {
    const certificate = await buildCertificateWithExtension(SCT_LIST_OID, Buffer.from([0x04, 0x02, 0x00, 0x42]));

    expect(parseExternallyIssuedCustomExtensions(certificate)).toEqual([
      { oid: SCT_LIST_OID, critical: false, value: "BAIAQg==", issuerAdded: true }
    ]);
    expect(
      parseExternallyIssuedCustomExtensions(certificate, [{ oid: SCT_LIST_OID, critical: false, value: "BAIAQg==" }])
    ).toEqual([{ oid: SCT_LIST_OID, critical: false, value: "BAIAQg==" }]);
  });

  // The CA can rewrite what it was asked for, so the record has to come off the certificate. Matching on
  // the OID alone would treat the rewritten value as the requester's own and replay it on renewal.
  it("records the value the certificate carries and flags it when the CA rewrote a requested extension", async () => {
    const certificate = await buildCertificateWithExtension(CUSTOM_OID, Buffer.from([0x04, 0x02, 0x00, 0x43]));

    const stored = parseExternallyIssuedCustomExtensions(certificate, [
      { oid: CUSTOM_OID, critical: false, value: encodeCustomExtensionValue(CUSTOM_OID, "ops-prod") }
    ]);

    expect(stored).toEqual([{ oid: CUSTOM_OID, critical: false, value: "BAIAQw==", issuerAdded: true }]);
    expect(toRequestCustomExtensions(stored)).toEqual([]);
  });
});
