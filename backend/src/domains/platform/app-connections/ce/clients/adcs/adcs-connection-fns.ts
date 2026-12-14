import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AdcsErrorCode,
  AdcsRpcAuthMethod,
  AdcsRpcEndpoint,
  AdcsRpcFailure,
  AdcsRpcRequestBody,
  AdcsTemplatesResult,
  GatewayProxyProtocol,
  TGatewayConnectionService,
  TGatewayPoolMemberFilter,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { GatewayTransportError } from "@app/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ADCSConnectionMethod } from "../../models/providers/adcs/adcs-connection-enums";
import { ValidateADCSConnectionCredentialsSchema } from "../../models/providers/adcs/adcs-connection-schemas";
import {
  TADCSConnectionAuth,
  TADCSConnectionConfig,
  TADCSConnectionTarget,
  TADCSKerberosCredentials
} from "../../models/providers/adcs/adcs-connection-types";
import { AdcsNoAnswerError } from "./adcs-connection-errors";

export type TADCSGatewayDeps = {
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayReadService: Pick<TGatewayReadService, "getGatewayById">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

export const getADCSConnectionListItem = () => ({
  name: "ADCS" as const,
  app: AppConnectionProvider.ADCS as const,
  methods: Object.values(ADCSConnectionMethod) as [ADCSConnectionMethod.UsernamePassword, ADCSConnectionMethod.Kerberos]
});

/**
 * A sign-in the AD CS side refused (a Kerberos failure, NTLM refused by a domain that restricts it) or a gateway too
 * old for Kerberos. Its message already tells the user what to fix, so callers that add their own guidance pass it
 * through instead.
 */
export class AdcsSignInError extends RuleViolationError {}

const hasAdcsKerberosCapability = (capabilities: unknown) =>
  (capabilities as Record<string, unknown> | null)?.adcsKerberos === true;

export const ADCS_KERBEROS_GATEWAY_POOL_FILTER: {
  filter: TGatewayPoolMemberFilter;
  unavailableMessage: string;
} = {
  filter: (gateway) => hasAdcsKerberosCapability(gateway.capabilities),
  unavailableMessage:
    "No online gateway in the connection's pool supports Kerberos for ADCS. Check that the pool's gateways are online and on the latest version."
};

export const getAdcsKerberosGatewayTooOldMessage = (gatewayName: string) =>
  `Gateway '${gatewayName}' is too old for Kerberos. Update it to the latest version.`;

const KRB_ERROR_NAME_REGEX = new RE2(/^[A-Za-z0-9_]{1,64}$/);

const describeAdcsKerberosFailure = (
  failure: Pick<AdcsRpcFailure, "errorCode" | "errorDetails" | "errorMessage">,
  credentials: TADCSKerberosCredentials
): string => {
  const details = failure.errorDetails ?? {};
  const { username, realm } = credentials;

  switch (failure.errorCode) {
    case AdcsErrorCode.KerberosUserUnknown:
      return `User '${username}' not found in '${realm}'. Use the pre-Windows 2000 logon name.`;
    case AdcsErrorCode.KerberosSpnUnknown: {
      const spn =
        typeof details.spn === "string" && details.spn ? details.spn : (credentials.spn ?? `host/${credentials.host}`);
      return `The domain controller doesn't recognize SPN '${spn}'. Set SPN to the CA server's name.`;
    }
    case AdcsErrorCode.KerberosBadPassword:
      return `Incorrect password for '${username}'.`;
    case AdcsErrorCode.KerberosAccountRevoked:
      return `Account '${username}' is disabled, locked out, or outside its logon hours.`;
    case AdcsErrorCode.KerberosPasswordExpired:
      return `The password for '${username}' has expired or must be changed.`;
    case AdcsErrorCode.KerberosNoAesKeys:
      return `Account '${username}' has no AES Kerberos keys. Change its password in Active Directory to create them.`;
    case AdcsErrorCode.KerberosSpnNoAes: {
      const spn =
        typeof details.spn === "string" && details.spn ? details.spn : (credentials.spn ?? `host/${credentials.host}`);
      return `The CA server's account for SPN '${spn}' doesn't allow AES. Enable AES for that account in Active Directory.`;
    }
    case AdcsErrorCode.KerberosClockSkew:
      return "The Gateway's clock is more than 5 minutes off the domain controller's.";
    case AdcsErrorCode.KerberosWrongRealm:
      return `Realm '${realm}' is wrong. Use the domain's DNS name, such as CORP.EXAMPLE.COM.`;
    case AdcsErrorCode.KerberosKdcNotFound:
      return `No domain controller found in DNS for '${realm}'. Check Realm or set KDC Address.`;
    case AdcsErrorCode.KerberosKdcUnreachable:
      return typeof details.kdcAddress === "string" && details.kdcAddress
        ? `Couldn't reach the domain controller at '${details.kdcAddress}'.`
        : "Couldn't reach the domain controller on TCP port 88.";
    case AdcsErrorCode.KerberosFailed: {
      const krbCode = Number.isInteger(details.krbCode) ? (details.krbCode as number) : undefined;
      const krbName =
        typeof details.krbName === "string" && KRB_ERROR_NAME_REGEX.test(details.krbName) ? details.krbName : undefined;
      const reason = [krbCode, krbName].filter((part) => part !== undefined).join(" ");
      return reason ? `Kerberos sign-in failed (${reason}).` : "Kerberos sign-in failed.";
    }
    default:
      return failure.errorMessage || "Kerberos sign-in failed.";
  }
};

const buildAdcsRequestAuth = (
  auth: TADCSConnectionAuth
): Pick<AdcsRpcRequestBody, "authMethod" | "username" | "password" | "realm" | "kdcAddress" | "spn"> => {
  switch (auth.method) {
    case ADCSConnectionMethod.UsernamePassword:
      return {
        authMethod: AdcsRpcAuthMethod.UsernamePassword,
        username: auth.credentials.username,
        password: auth.credentials.password
      };
    case ADCSConnectionMethod.Kerberos:
      return {
        authMethod: AdcsRpcAuthMethod.Kerberos,
        username: auth.credentials.username,
        password: auth.credentials.password,
        realm: auth.credentials.realm,
        ...(auth.credentials.kdcAddress ? { kdcAddress: auth.credentials.kdcAddress } : {}),
        ...(auth.credentials.spn ? { spn: auth.credentials.spn } : {})
      };
    default:
      throw new RuleViolationError({
        message: `Unsupported ADCS connection method '${(auth as { method: string }).method}'`
      });
  }
};

/**
 * Runs a single MS-WCCE operation on the gateway that sits inside the customer
 * network. AD CS speaks DCOM, which the control plane cannot reach directly, so
 * a gateway is always required for this connection.
 */
export const executeAdcsGatewayOperation = async <T>(
  args: TADCSConnectionTarget & {
    endpoint: AdcsRpcEndpoint;
    caName?: string;
    params?: Record<string, unknown>;
  },
  deps: TADCSGatewayDeps
): Promise<T> => {
  const { gatewayConnectionService, gatewayReadService, gatewayRoutingService } = deps;
  const isKerberos = args.method === ADCSConnectionMethod.Kerberos;

  if (args.gatewayPoolId && !gatewayRoutingService) {
    throw new RuleViolationError({ message: "Pool-backed connections require gatewayRoutingService at the call site" });
  }

  let { gatewayId } = args;
  if (args.gatewayPoolId && gatewayRoutingService) {
    try {
      gatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
        gatewayId: args.gatewayId,
        gatewayPoolId: args.gatewayPoolId,
        ...(isKerberos ? ADCS_KERBEROS_GATEWAY_POOL_FILTER : {})
      });
    } catch (error) {
      // The pool reports a missing Kerberos-capable member through our unavailableMessage as a plain BadRequestError.
      if (isKerberos && isBadRequestError(error)) {
        throw new AdcsSignInError({ message: error.message });
      }
      throw error;
    }
  }

  if (!gatewayId) {
    throw new RuleViolationError({
      message: "ADCS connections require a gateway to reach the certificate authority."
    });
  }

  if (isKerberos && args.gatewayId) {
    const gateway = await gatewayReadService.getGatewayById(gatewayId);
    if (!hasAdcsKerberosCapability(gateway.capabilities)) {
      throw new AdcsSignInError({ message: getAdcsKerberosGatewayTooOldMessage(gateway.name) });
    }
  }

  const connectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost: args.credentials.host,
    targetPort: 0
  });
  if (!connectionDetails) {
    throw new RuleViolationError({ message: "Unable to connect to gateway, no platform connection details found" });
  }

  let isRequestUnanswered = false;
  const response = await gatewayConnectionService
    .withProxy(
      async (port) =>
        gatewayConnectionService.agent
          .adcs<T>({
            port,
            endpoint: args.endpoint,
            body: {
              ...buildAdcsRequestAuth(args),
              caName: args.caName,
              params: args.params
            }
          })
          .catch((error: unknown) => {
            isRequestUnanswered = true;
            throw error;
          }),
      {
        protocol: GatewayProxyProtocol.Adcs,
        ...connectionDetails
      }
    )
    .catch((error: unknown) => {
      if (isRequestUnanswered && !(error instanceof GatewayTransportError) && error instanceof Error) {
        throw new AdcsNoAnswerError({ message: error.message });
      }
      throw error;
    });

  if (!response.ok) {
    if (args.method === ADCSConnectionMethod.Kerberos && response.errorCode) {
      throw new AdcsSignInError({ message: describeAdcsKerberosFailure(response, args.credentials) });
    }
    if (args.method === ADCSConnectionMethod.UsernamePassword && response.errorCode === AdcsErrorCode.NtlmRefused) {
      throw new AdcsSignInError({
        message: "The AD CS server refused NTLM sign-in. If your domain restricts NTLM, use the Kerberos method."
      });
    }

    const errorMessage = response.errorMessage ?? "";
    // E_INVALIDARG (0x80070057) from the CA almost always means the CA authority name
    // or the requested template is wrong, rather than a transport-level failure.
    if (errorMessage.includes("E_INVALIDARG") || errorMessage.includes("0x80070057")) {
      throw new RuleViolationError({
        message:
          "The certificate authority rejected the request (E_INVALIDARG). Verify the certificate authority name and template are correct for this host."
      });
    }
    throw new RuleViolationError({ message: `ADCS gateway operation failed: ${errorMessage}` });
  }
  return response.result;
};

/**
 * Confirms the certificate authority name is correct and reachable by listing its templates over
 * the gateway. AD CS rejects an unknown authority name with E_INVALIDARG, so a successful listing
 * proves both that the gateway/credentials work and that the name matches a CA published on the
 * host. Throws an actionable BadRequestError otherwise.
 */
const assertAdcsCaIsReachable = async (
  caName: string,
  target: TADCSConnectionTarget,
  deps: TADCSGatewayDeps,
  wasDiscovered: boolean
): Promise<void> => {
  try {
    await executeAdcsGatewayOperation<AdcsTemplatesResult>({ ...target, endpoint: "/v1/templates", caName }, deps);
  } catch (error) {
    if (error instanceof AdcsSignInError) throw error;
    // A wrong name surfaces as E_INVALIDARG, whose message repeats the same guidance, so only append
    // the underlying detail when it adds something (e.g. a transport failure like an SMB/DCOM timeout).
    const detail = (error as Error)?.message ?? "";
    const extraDetail = detail && !detail.includes("E_INVALIDARG") ? ` (${detail})` : "";
    const guidance = wasDiscovered
      ? `The certificate authority name "${caName}" was discovered from the host, but the gateway could not reach the certificate authority to list its templates. Verify the gateway can connect to the AD CS host over DCOM (MS-WCCE).`
      : `Could not reach certificate authority "${caName}" through the gateway. Verify the certificate authority name is correct and that the gateway can connect to the AD CS host.`;
    throw new RuleViolationError({ message: `${guidance}${extraDetail}` });
  }
};

/**
 * Returns the caller-supplied CA name, or discovers it from the CA host's registry over the
 * gateway (the CertSvc "Active" value) when omitted. `getTarget` is only invoked when a gateway
 * call is needed, so callers that already have a CA name and do not request validation pay no
 * gateway/credential cost. When `ensureReachable` is set, the resolved name is validated against
 * the CA before it is returned.
 */
export const resolveAdcsCaName = async (
  caName: string | undefined,
  getTarget: () => Promise<TADCSConnectionTarget>,
  deps: TADCSGatewayDeps,
  options?: { ensureReachable?: boolean }
): Promise<string> => {
  const ensureReachable = options?.ensureReachable ?? false;

  if (caName) {
    if (ensureReachable) {
      await assertAdcsCaIsReachable(caName, await getTarget(), deps, false);
    }
    return caName;
  }

  const target = await getTarget();
  const discovered = await executeAdcsGatewayOperation<{ caName: string }>(
    { ...target, endpoint: "/v1/discover-ca" },
    deps
  );
  if (!discovered?.caName) {
    throw new RuleViolationError({
      message:
        "Could not automatically discover the certificate authority name from the host. Provide the Certificate Authority name explicitly."
    });
  }

  // Discovery above proves SMB/registry reachability plus credentials; this second check proves the CA is
  // reachable over the different DCOM/MS-WCCE path and can list templates, which is what issuance actually
  // needs. A CA that discovers but cannot list templates is exactly the broken state we reject up front.
  if (ensureReachable) {
    await assertAdcsCaIsReachable(discovered.caName, target, deps, true);
  }

  return discovered.caName;
};

// The gateway drops a DOMAIN\ prefix or UPN suffix and signs in as <name>@<realm>, so another domain's name would
// silently name a different account. The NetBIOS domain name differs from the realm, so a prefix can't be compared.
const assertKerberosUsernameMatchesRealm = (username: string, realm: string) => {
  if (username.includes("\\")) {
    throw new RuleViolationError({
      message: "Enter the pre-Windows 2000 logon name without a domain, such as svc-pki."
    });
  }
  const atIndex = username.lastIndexOf("@");
  if (atIndex === -1) return;

  if (username.slice(atIndex + 1).toUpperCase() !== realm.toUpperCase()) {
    throw new RuleViolationError({
      message: `Username '${username}' doesn't match Realm '${realm}'. Use the pre-Windows 2000 logon name.`
    });
  }
};

export const validateADCSConnectionCredentials = async (
  config: TADCSConnectionConfig,
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >,
  gatewayReadService: Pick<TGatewayReadService, "getGatewayById">
) => {
  // An update body is parsed without knowing the connection's method, so keep only this method's fields.
  const parsed = ValidateADCSConnectionCredentialsSchema.safeParse({
    method: config.method,
    credentials: config.credentials
  });
  if (!parsed.success) {
    throw new RuleViolationError({
      message: `Invalid credential format for ADCS Connection with method '${config.method}'`
    });
  }
  const auth = parsed.data;

  if (auth.method === ADCSConnectionMethod.Kerberos) {
    assertKerberosUsernameMatchesRealm(auth.credentials.username, auth.credentials.realm);
  }

  try {
    await executeAdcsGatewayOperation<{ ok: boolean }>(
      {
        gatewayId: config.gatewayId,
        gatewayPoolId: config.gatewayPoolId,
        ...auth,
        endpoint: "/v1/test"
      },
      { gatewayConnectionService, gatewayReadService }
    );

    return auth.credentials;
  } catch (error) {
    throw new RuleViolationError({
      message: `Unable to validate connection: ${
        (error as Error)?.message?.replaceAll(auth.credentials.password, "********************") ?? "verify credentials"
      }`
    });
  }
};
