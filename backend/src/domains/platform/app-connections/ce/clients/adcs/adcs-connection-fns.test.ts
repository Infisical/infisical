import { beforeEach, describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { FakeGatewayConnectionService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-connection-service";
import { GatewayTransportError } from "@app/lib/errors";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ADCSConnectionMethod } from "../../models/providers/adcs/adcs-connection-enums";
import { ADCSKerberosCredentialsSchema } from "../../models/providers/adcs/adcs-connection-schemas";
import {
  TADCSConnection,
  TADCSConnectionConfig,
  TADCSKerberosCredentials
} from "../../models/providers/adcs/adcs-connection-types";
import {
  SanitizedADCSConnectionSchema,
  UpdateADCSConnectionSchema
} from "../../router/schemas/adcs-connection-schemas";
import { AdcsNoAnswerError } from "./adcs-connection-errors";
import {
  ADCS_KERBEROS_GATEWAY_POOL_FILTER,
  AdcsSignInError,
  executeAdcsGatewayOperation,
  resolveAdcsCaName,
  TADCSGatewayDeps,
  validateADCSConnectionCredentials
} from "./adcs-connection-fns";
import { AdcsConnectionService } from "./adcs-connection-service";

let gateway = new FakeGatewayConnectionService();

const respondOk = () =>
  gateway.agent.responses.set("adcs", {
    ok: true,
    status: 200,
    result: { ok: true }
  });

const sentBody = (index: number) =>
  JSON.parse(JSON.stringify(gateway.agent.calls[index].args.body)) as Record<string, unknown>;

const GATEWAY_ID = "3c90c3cc-0d44-4b50-8888-8dd25736052a";
const POOL_GATEWAY_ID = "6a1f6d7e-2b8c-4f3a-9e1d-7c5b4a3d2e10";
const GATEWAY_POOL_ID = "8f0c3a8e-5b1d-4d6e-9c2a-1e7f4b6d2a90";

const KERBEROS_CREDENTIALS: TADCSKerberosCredentials = {
  host: "ca01.corp.example.com",
  username: "svc-pki",
  password: "s3cret-pass",
  realm: "CORP.EXAMPLE.COM"
};
const NTLM_CREDENTIALS = { host: "ca01.corp.example.com", username: "CORP\\svc-pki", password: "s3cret-pass" };

const buildDeps = ({ adcsKerberos }: { adcsKerberos?: boolean } = {}) => {
  const getGatewayById = vi.fn(async (gatewayId: string) => ({
    id: gatewayId,
    name: "gw-east",
    capabilities: adcsKerberos === undefined ? {} : { adcsKerberos }
  }));
  const resolveEffectiveGatewayId = vi.fn<(dto: Record<string, unknown>) => Promise<string>>(
    async () => POOL_GATEWAY_ID
  );
  const deps = {
    gatewayReadService: { getGatewayById },
    gatewayConnectionService: gateway,
    gatewayRoutingService: { resolveEffectiveGatewayId }
  } as unknown as Required<TADCSGatewayDeps>;
  return { deps, getGatewayById, resolveEffectiveGatewayId };
};

const respondWithError = (error: { message: string; code?: string; details?: Record<string, unknown> }) => {
  gateway.agent.responses.set("adcs", {
    ok: false,
    status: 502,
    errorMessage: error.message,
    errorCode: error.code,
    errorDetails: error.details
  });
};

beforeEach(() => {
  gateway = new FakeGatewayConnectionService();
  respondOk();
});

describe("Kerberos gateway capability gate", () => {
  test("refuses a single gateway that does not report adcsKerberos", async () => {
    const { deps } = buildDeps();

    const result = executeAdcsGatewayOperation(
      {
        gatewayId: GATEWAY_ID,
        method: ADCSConnectionMethod.Kerberos,
        credentials: KERBEROS_CREDENTIALS,
        endpoint: "/v1/test"
      },
      deps
    );

    await expect(result).rejects.toBeInstanceOf(AdcsSignInError);
    await expect(result).rejects.toThrow("Gateway 'gw-east' is too old for Kerberos. Update it to the latest version.");
    expect(gateway.agent.calls).toHaveLength(0);
  });

  test("runs on a single gateway that reports adcsKerberos", async () => {
    const { deps } = buildDeps({ adcsKerberos: true });

    await executeAdcsGatewayOperation(
      {
        gatewayId: GATEWAY_ID,
        method: ADCSConnectionMethod.Kerberos,
        credentials: KERBEROS_CREDENTIALS,
        endpoint: "/v1/test"
      },
      deps
    );

    expect(gateway.agent.calls).toHaveLength(1);
  });

  test("does not check capabilities for NTLM", async () => {
    const { deps, getGatewayById } = buildDeps();

    await executeAdcsGatewayOperation(
      {
        gatewayId: GATEWAY_ID,
        method: ADCSConnectionMethod.UsernamePassword,
        credentials: NTLM_CREDENTIALS,
        endpoint: "/v1/test"
      },
      deps
    );

    expect(getGatewayById).not.toHaveBeenCalled();
    expect(gateway.agent.calls).toHaveLength(1);
  });

  test("selects a pool member through the Kerberos filter and message", async () => {
    const { deps, resolveEffectiveGatewayId, getGatewayById } = buildDeps();

    await executeAdcsGatewayOperation(
      {
        gatewayPoolId: GATEWAY_POOL_ID,
        method: ADCSConnectionMethod.Kerberos,
        credentials: KERBEROS_CREDENTIALS,
        endpoint: "/v1/test"
      },
      deps
    );

    expect(resolveEffectiveGatewayId).toHaveBeenCalledWith(
      expect.objectContaining({
        gatewayPoolId: GATEWAY_POOL_ID,
        filter: ADCS_KERBEROS_GATEWAY_POOL_FILTER.filter,
        unavailableMessage:
          "No online gateway in the connection's pool supports Kerberos for ADCS. Check that the pool's gateways are online and on the latest version."
      })
    );
    expect(getGatewayById).not.toHaveBeenCalled();
  });

  test("pool filter keeps only gateways reporting adcsKerberos", () => {
    const { filter } = ADCS_KERBEROS_GATEWAY_POOL_FILTER;
    const gatewayWith = (capabilities: unknown) => ({ capabilities }) as Parameters<typeof filter>[0];

    expect(filter(gatewayWith({ adcsKerberos: true }))).toBe(true);
    expect(filter(gatewayWith({ adcsKerberos: false }))).toBe(false);
    expect(filter(gatewayWith({}))).toBe(false);
    expect(filter(gatewayWith(null))).toBe(false);
  });

  test("an NTLM pool selection passes no filter", async () => {
    const { deps, resolveEffectiveGatewayId } = buildDeps();

    await executeAdcsGatewayOperation(
      {
        gatewayPoolId: GATEWAY_POOL_ID,
        method: ADCSConnectionMethod.UsernamePassword,
        credentials: NTLM_CREDENTIALS,
        endpoint: "/v1/test"
      },
      deps
    );

    expect(resolveEffectiveGatewayId.mock.calls[0][0]).not.toHaveProperty("filter");
  });

  test("a pool with no Kerberos-capable member is a Kerberos error", async () => {
    const { deps, resolveEffectiveGatewayId } = buildDeps();
    resolveEffectiveGatewayId.mockRejectedValueOnce(
      new RuleViolationError({ message: ADCS_KERBEROS_GATEWAY_POOL_FILTER.unavailableMessage })
    );

    const result = executeAdcsGatewayOperation(
      {
        gatewayPoolId: GATEWAY_POOL_ID,
        method: ADCSConnectionMethod.Kerberos,
        credentials: KERBEROS_CREDENTIALS,
        endpoint: "/v1/test"
      },
      deps
    );

    await expect(result).rejects.toBeInstanceOf(AdcsSignInError);
    await expect(result).rejects.toThrow(ADCS_KERBEROS_GATEWAY_POOL_FILTER.unavailableMessage);
  });
});

describe("gateway request body", () => {
  test("NTLM sends authMethod and no Kerberos fields", async () => {
    const { deps } = buildDeps();

    await executeAdcsGatewayOperation(
      {
        gatewayId: GATEWAY_ID,
        method: ADCSConnectionMethod.UsernamePassword,
        credentials: NTLM_CREDENTIALS,
        endpoint: "/v1/templates",
        caName: "corp-CA01-CA"
      },
      deps
    );

    expect(gateway.agent.calls[0].args.endpoint).toBe("/v1/templates");
    expect(sentBody(0)).toEqual({
      authMethod: "username-password",
      username: "CORP\\svc-pki",
      password: "s3cret-pass",
      caName: "corp-CA01-CA"
    });
  });

  test("Kerberos sends realm, KDC address and SPN", async () => {
    const { deps } = buildDeps({ adcsKerberos: true });

    await executeAdcsGatewayOperation(
      {
        gatewayId: GATEWAY_ID,
        method: ADCSConnectionMethod.Kerberos,
        credentials: {
          ...KERBEROS_CREDENTIALS,
          kdcAddress: "dc01.corp.example.com",
          spn: "host/ca01.corp.example.com"
        },
        endpoint: "/v1/enroll",
        caName: "corp-CA01-CA",
        params: { template: "WebServer", csr: "MIIB" }
      },
      deps
    );

    expect(sentBody(0)).toEqual({
      authMethod: "kerberos",
      username: "svc-pki",
      password: "s3cret-pass",
      realm: "CORP.EXAMPLE.COM",
      kdcAddress: "dc01.corp.example.com",
      spn: "host/ca01.corp.example.com",
      caName: "corp-CA01-CA",
      params: { template: "WebServer", csr: "MIIB" }
    });
  });

  test("Kerberos omits an unset KDC address and SPN", async () => {
    const { deps } = buildDeps({ adcsKerberos: true });

    await executeAdcsGatewayOperation(
      {
        gatewayId: GATEWAY_ID,
        method: ADCSConnectionMethod.Kerberos,
        credentials: KERBEROS_CREDENTIALS,
        endpoint: "/v1/test"
      },
      deps
    );

    expect(Object.keys(sentBody(0)).sort()).toEqual(["authMethod", "password", "realm", "username"]);
  });
});

describe("gateway Kerberos error codes", () => {
  const runKerberos = async (credentials: TADCSKerberosCredentials = KERBEROS_CREDENTIALS) => {
    const { deps } = buildDeps({ adcsKerberos: true });
    return executeAdcsGatewayOperation(
      { gatewayId: GATEWAY_ID, method: ADCSConnectionMethod.Kerberos, credentials, endpoint: "/v1/test" },
      deps
    );
  };

  test.each([
    [
      "kerberos_user_unknown",
      undefined,
      "User 'svc-pki' not found in 'CORP.EXAMPLE.COM'. Use the pre-Windows 2000 logon name."
    ],
    [
      "kerberos_spn_unknown",
      { spn: "cifs/10.0.4.20" },
      "The domain controller doesn't recognize SPN 'cifs/10.0.4.20'. Set SPN to the CA server's name."
    ],
    ["kerberos_bad_password", undefined, "Incorrect password for 'svc-pki'."],
    ["kerberos_account_revoked", undefined, "Account 'svc-pki' is disabled, locked out, or outside its logon hours."],
    ["kerberos_password_expired", undefined, "The password for 'svc-pki' has expired or must be changed."],
    [
      "kerberos_no_aes_keys",
      undefined,
      "Account 'svc-pki' has no AES Kerberos keys. Change its password in Active Directory to create them."
    ],
    [
      "kerberos_spn_no_aes",
      { spn: "host/ca01.corp.example.com" },
      "The CA server's account for SPN 'host/ca01.corp.example.com' doesn't allow AES. Enable AES for that account in Active Directory."
    ],
    ["kerberos_clock_skew", undefined, "The Gateway's clock is more than 5 minutes off the domain controller's."],
    [
      "kerberos_wrong_realm",
      undefined,
      "Realm 'CORP.EXAMPLE.COM' is wrong. Use the domain's DNS name, such as CORP.EXAMPLE.COM."
    ],
    [
      "kerberos_kdc_not_found",
      undefined,
      "No domain controller found in DNS for 'CORP.EXAMPLE.COM'. Check Realm or set KDC Address."
    ],
    ["kerberos_kdc_unreachable", undefined, "Couldn't reach the domain controller on TCP port 88."],
    [
      "kerberos_kdc_unreachable",
      { kdcAddress: "dc01.corp.example.com:1088" },
      "Couldn't reach the domain controller at 'dc01.corp.example.com:1088'."
    ],
    ["kerberos_failed", { krbCode: 12, krbName: "KDC_ERR_POLICY" }, "Kerberos sign-in failed (12 KDC_ERR_POLICY)."],
    ["kerberos_failed", undefined, "Kerberos sign-in failed."]
  ])("%s %j", async (code, details, expected) => {
    respondWithError({ message: `Kerberos sign-in failed (${code})`, code, ...(details ? { details } : {}) });

    const result = runKerberos();

    await expect(result).rejects.toBeInstanceOf(AdcsSignInError);
    await expect(result).rejects.toThrow(expected);
  });

  test("an SPN error without details names the SPN the connection uses", async () => {
    respondWithError({ message: "Kerberos sign-in failed (kerberos_spn_unknown)", code: "kerberos_spn_unknown" });

    await expect(runKerberos({ ...KERBEROS_CREDENTIALS, host: "10.0.4.20" })).rejects.toThrow(
      "The domain controller doesn't recognize SPN 'host/10.0.4.20'. Set SPN to the CA server's name."
    );
  });

  test("an error without a code keeps today's message", async () => {
    respondWithError({ message: "Failed to connect to the ADCS host" });

    const result = runKerberos();

    await expect(result).rejects.not.toBeInstanceOf(AdcsSignInError);
    await expect(result).rejects.toThrow("ADCS gateway operation failed: Failed to connect to the ADCS host");
  });

  test("an NTLM sign-in the CA refused points at the Kerberos method", async () => {
    respondWithError({ message: "Failed to connect to the ADCS host", code: "ntlm_refused" });
    const { deps } = buildDeps();

    await expect(
      executeAdcsGatewayOperation(
        {
          gatewayId: GATEWAY_ID,
          method: ADCSConnectionMethod.UsernamePassword,
          credentials: NTLM_CREDENTIALS,
          endpoint: "/v1/test"
        },
        deps
      )
    ).rejects.toThrow("The AD CS server refused NTLM sign-in. If your domain restricts NTLM, use the Kerberos method.");
  });

  test("E_INVALIDARG keeps its CA name guidance", async () => {
    respondWithError({ message: "CertServerRequest failed: E_INVALIDARG" });

    await expect(runKerberos()).rejects.toThrow(
      "The certificate authority rejected the request (E_INVALIDARG). Verify the certificate authority name and template are correct for this host."
    );
  });

  test("the CA reachability check passes Kerberos errors through unchanged", async () => {
    respondWithError({ message: "Kerberos sign-in failed (kerberos_bad_password)", code: "kerberos_bad_password" });
    const { deps } = buildDeps({ adcsKerberos: true });

    await expect(
      resolveAdcsCaName(
        "corp-CA01-CA",
        async () => ({
          gatewayId: GATEWAY_ID,
          method: ADCSConnectionMethod.Kerberos,
          credentials: KERBEROS_CREDENTIALS
        }),
        deps,
        { ensureReachable: true }
      )
    ).rejects.toThrow(new AdcsSignInError({ message: "Incorrect password for 'svc-pki'." }));
  });

  // An NTLM connection saved before the domain blocked NTLM: the hint must not sit behind "verify the CA name".
  test("the CA reachability check passes an NTLM refusal through unchanged", async () => {
    respondWithError({ message: "Failed to connect to the ADCS host", code: "ntlm_refused" });
    const { deps } = buildDeps();

    await expect(
      resolveAdcsCaName(
        "corp-CA01-CA",
        async () => ({
          gatewayId: GATEWAY_ID,
          method: ADCSConnectionMethod.UsernamePassword,
          credentials: NTLM_CREDENTIALS
        }),
        deps,
        { ensureReachable: true }
      )
    ).rejects.toThrow(
      new AdcsSignInError({
        message: "The AD CS server refused NTLM sign-in. If your domain restricts NTLM, use the Kerberos method."
      })
    );
  });

  test("the CA reachability check still wraps other errors", async () => {
    respondWithError({ message: "Failed to connect to the ADCS host" });
    const { deps } = buildDeps({ adcsKerberos: true });

    await expect(
      resolveAdcsCaName(
        "corp-CA01-CA",
        async () => ({
          gatewayId: GATEWAY_ID,
          method: ADCSConnectionMethod.Kerberos,
          credentials: KERBEROS_CREDENTIALS
        }),
        deps,
        { ensureReachable: true }
      )
    ).rejects.toThrow(/^Could not reach certificate authority "corp-CA01-CA" through the gateway/);
  });
});

describe("gateway requests without an answer", () => {
  const enroll = () =>
    executeAdcsGatewayOperation(
      {
        gatewayId: GATEWAY_ID,
        method: ADCSConnectionMethod.UsernamePassword,
        credentials: NTLM_CREDENTIALS,
        endpoint: "/v1/enroll"
      },
      buildDeps().deps
    );

  test("a request sent through the gateway that got no answer is marked unanswered", async () => {
    gateway.agent.responses.set("adcs", new Error("ADCS RPC timed out after 90000ms"));
    const error = await enroll().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AdcsNoAnswerError);
    expect((error as Error).message).toBe("ADCS RPC timed out after 90000ms");
  });

  test("a gateway that was never reached stays a transport error", async () => {
    gateway.proxyFailures.set(GATEWAY_ID, new GatewayTransportError({ message: "relay unreachable" }));
    const error = await enroll().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayTransportError);
    expect(error).not.toBeInstanceOf(AdcsNoAnswerError);
  });

  test("an error the gateway answered with is not marked unanswered", async () => {
    respondWithError({ message: "Denied by policy" });
    const error = await enroll().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error).not.toBeInstanceOf(AdcsNoAnswerError);
  });
});

describe("validateADCSConnectionCredentials", () => {
  const kerberosConfig = (credentials: Partial<TADCSKerberosCredentials>) =>
    ({
      app: AppConnectionProvider.ADCS,
      method: ADCSConnectionMethod.Kerberos,
      gatewayId: GATEWAY_ID,
      credentials: { ...KERBEROS_CREDENTIALS, ...credentials }
    }) as TADCSConnectionConfig;

  test.each(["svc-pki", "svc-pki@CORP.EXAMPLE.COM", "svc-pki@corp.example.com"])(
    "accepts username %s",
    async (username) => {
      const { deps } = buildDeps({ adcsKerberos: true });

      await expect(
        validateADCSConnectionCredentials(
          kerberosConfig({ username }),
          deps.gatewayConnectionService,
          deps.gatewayReadService
        )
      ).resolves.toMatchObject({ username });
    }
  );

  // The gateway drops a domain prefix, so OTHER\\svc-pki would sign in as svc-pki in the connection's realm.
  test.each(["CORP\\svc-pki", "OTHER\\svc-pki", "CORP\\svc-pki@corp.example.com"])(
    "refuses a domain prefix in %s before calling the gateway",
    async (username) => {
      const { deps } = buildDeps({ adcsKerberos: true });

      await expect(
        validateADCSConnectionCredentials(
          kerberosConfig({ username }),
          deps.gatewayConnectionService,
          deps.gatewayReadService
        )
      ).rejects.toThrow("Enter the pre-Windows 2000 logon name without a domain, such as svc-pki.");
      expect(gateway.agent.calls).toHaveLength(0);
    }
  );

  test("rejects a username for another domain before calling the gateway", async () => {
    const { deps } = buildDeps({ adcsKerberos: true });

    await expect(
      validateADCSConnectionCredentials(
        kerberosConfig({ username: "svc@acme.com" }),
        deps.gatewayConnectionService,
        deps.gatewayReadService
      )
    ).rejects.toThrow(
      "Username 'svc@acme.com' doesn't match Realm 'CORP.EXAMPLE.COM'. Use the pre-Windows 2000 logon name."
    );
    expect(gateway.agent.calls).toHaveLength(0);
  });

  test("returns only the fields of the connection's method", async () => {
    const { deps } = buildDeps();

    const credentials = await validateADCSConnectionCredentials(
      {
        app: AppConnectionProvider.ADCS,
        method: ADCSConnectionMethod.UsernamePassword,
        gatewayId: GATEWAY_ID,
        credentials: { ...NTLM_CREDENTIALS, realm: "CORP.EXAMPLE.COM", spn: "host/ca01" }
      } as TADCSConnectionConfig,
      deps.gatewayConnectionService,
      deps.gatewayReadService
    );

    expect(credentials).toEqual(NTLM_CREDENTIALS);
  });

  test("redacts the password from gateway errors", async () => {
    respondWithError({ message: "logon failed for password s3cret-pass" });
    const { deps } = buildDeps({ adcsKerberos: true });

    await expect(
      validateADCSConnectionCredentials(kerberosConfig({}), deps.gatewayConnectionService, deps.gatewayReadService)
    ).rejects.toThrow(
      "Unable to validate connection: ADCS gateway operation failed: logon failed for password ********************"
    );
  });
});

describe("Kerberos credentials schema", () => {
  test("turns a blank SPN and KDC address into undefined", () => {
    const parsed = ADCSKerberosCredentialsSchema.parse({ ...KERBEROS_CREDENTIALS, spn: "  ", kdcAddress: "" });

    expect(parsed.spn).toBeUndefined();
    expect(parsed.kdcAddress).toBeUndefined();
  });

  test("uppercases the realm and accepts an IPv6 KDC address with a port", () => {
    const parsed = ADCSKerberosCredentialsSchema.parse({
      ...KERBEROS_CREDENTIALS,
      realm: " corp.example.com ",
      kdcAddress: "[fd00::10]:88"
    });

    expect(parsed.realm).toBe("CORP.EXAMPLE.COM");
    expect(parsed.kdcAddress).toBe("[fd00::10]:88");
  });

  test.each([
    ["realm", "CORP EXAMPLE"],
    ["realm", ""],
    ["spn", "host/ca01@CORP.EXAMPLE.COM"],
    ["spn", "ca01.corp.example.com"],
    ["spn", "host/ca01.corp.example.com."],
    ["spn", "host/ca01:1234"],
    ["spn", "cifs/ca01/corp.example.com"],
    ["kdcAddress", "dc01;rm -rf"],
    ["kdcAddress", "dc01:99999"],
    ["kdcAddress", "dc01:"],
    ["kdcAddress", "[fd00::10]:0"]
  ])("rejects %s %j", (field, value) => {
    expect(ADCSKerberosCredentialsSchema.safeParse({ ...KERBEROS_CREDENTIALS, [field]: value }).success).toBe(false);
  });

  test.each([
    ["spn", "host/ca01.corp.example.com"],
    ["spn", "host/10.0.4.20"],
    ["kdcAddress", "dc01.corp.example.com:1088"],
    ["kdcAddress", "10.0.0.10"],
    ["kdcAddress", "fd00::10"]
  ])("accepts %s %j", (field, value) => {
    expect(ADCSKerberosCredentialsSchema.safeParse({ ...KERBEROS_CREDENTIALS, [field]: value }).success).toBe(true);
  });
});

describe("update credentials schema", () => {
  test("keeps realm, KDC address and SPN of a Kerberos body", () => {
    const parsed = UpdateADCSConnectionSchema.parse({
      credentials: { ...KERBEROS_CREDENTIALS, kdcAddress: "10.0.0.10", spn: "host/ca01.corp.example.com" }
    });

    expect(parsed.credentials).toMatchObject({ realm: "CORP.EXAMPLE.COM", kdcAddress: "10.0.0.10" });
  });

  test("shows the field's own message for a bad Kerberos field", () => {
    const result = UpdateADCSConnectionSchema.safeParse({
      credentials: { ...KERBEROS_CREDENTIALS, spn: "host/ca01@CORP" }
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe("SPN must look like host/ca01.corp.example.com, without a realm");
  });

  test("accepts an NTLM body", () => {
    expect(UpdateADCSConnectionSchema.safeParse({ credentials: NTLM_CREDENTIALS }).success).toBe(true);
  });
});

describe("Kerberos connection response", () => {
  test("never includes the password", () => {
    const kerberosResponse = SanitizedADCSConnectionSchema.options.find(
      (option) => option.shape.method.value === ADCSConnectionMethod.Kerberos
    );

    expect(kerberosResponse?.shape.credentials.parse(KERBEROS_CREDENTIALS)).not.toHaveProperty("password");
  });
});

describe("gateway changed without revalidating", () => {
  test("a Kerberos operation on a gateway too old for it says so", async () => {
    const { deps } = buildDeps();
    const connection = {
      id: "conn-1",
      app: AppConnectionProvider.ADCS,
      method: ADCSConnectionMethod.Kerberos,
      gatewayId: GATEWAY_ID,
      gatewayPoolId: null,
      credentials: KERBEROS_CREDENTIALS
    } as unknown as TADCSConnection;
    const service = new AdcsConnectionService(
      async <T>() => connection as T,
      deps.gatewayConnectionService,
      deps.gatewayReadService,
      deps.gatewayRoutingService
    );

    await expect(
      service.listCertificateTemplates(
        "conn-1",
        "corp-CA01-CA",
        {} as Parameters<typeof service.listCertificateTemplates>[2]
      )
    ).rejects.toThrow("Gateway 'gw-east' is too old for Kerberos. Update it to the latest version.");
    expect(gateway.agent.calls).toHaveLength(0);
  });
});
