import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AdcsErrorCode,
  AdcsRpcAuthMethod,
  AdcsRpcEndpoint,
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
import { TADCSConnectionAuth, TADCSConnectionTarget } from "../../models/providers/adcs/adcs-connection-types";
import {
  AdcsNoAnswerError,
  AdcsSignInError,
  describeAdcsKerberosFailure,
  getAdcsKerberosGatewayTooOldMessage
} from "./errors";

export type TAdcsClientDeps = {
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayReadService: Pick<TGatewayReadService, "getGatewayById">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

export const adcsConnectionOption = () => ({
  name: "ADCS" as const,
  app: AppConnectionProvider.ADCS as const,
  methods: Object.values(ADCSConnectionMethod) as [ADCSConnectionMethod.UsernamePassword, ADCSConnectionMethod.Kerberos]
});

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

// AD CS speaks DCOM, which we can't reach from the platform, so this connection always needs a gateway.
export class AdcsClient {
  constructor(
    private readonly connection: TADCSConnectionTarget,
    private readonly deps: TAdcsClientDeps
  ) {}

  /**
   * Uses the given CA name, or reads it from the CA host's registry (CertSvc "Active") over the gateway.
   * `getClient` only runs when a gateway call is needed, so a known name with no validation costs nothing.
   */
  static async resolveCaName(
    caName: string | undefined,
    getClient: () => Promise<AdcsClient>,
    options?: { ensureReachable?: boolean }
  ): Promise<string> {
    const ensureReachable = options?.ensureReachable ?? false;

    if (caName) {
      if (ensureReachable) {
        await (await getClient()).assertCaIsReachable(caName, false);
      }
      return caName;
    }

    const client = await getClient();
    const discovered = await client.execute<{ caName: string }>({ endpoint: "/v1/discover-ca" });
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
      await client.assertCaIsReachable(discovered.caName, true);
    }

    return discovered.caName;
  }

  async execute<T>(operation: {
    endpoint: AdcsRpcEndpoint;
    caName?: string;
    params?: Record<string, unknown>;
  }): Promise<T> {
    const args = { ...this.connection, ...operation };
    const { gatewayConnectionService, gatewayReadService, gatewayRoutingService } = this.deps;
    const isKerberos = args.method === ADCSConnectionMethod.Kerberos;

    if (args.gatewayPoolId && !gatewayRoutingService) {
      throw new RuleViolationError({
        message: "Pool-backed connections require gatewayRoutingService at the call site"
      });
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
        // No Kerberos-capable pool member comes back as a plain RuleViolationError with our unavailableMessage.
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
                ...AdcsClient.buildAdcsRequestAuth(args),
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
  }

  async validateCredentials() {
    const config = this.connection;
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
      AdcsClient.assertKerberosUsernameMatchesRealm(auth.credentials.username, auth.credentials.realm);
    }

    try {
      await new AdcsClient(
        {
          gatewayId: config.gatewayId,
          gatewayPoolId: config.gatewayPoolId,
          ...auth
        },
        this.deps
      ).execute<{ ok: boolean }>({ endpoint: "/v1/test" });

      return auth.credentials;
    } catch (error) {
      throw new RuleViolationError({
        message: `Unable to validate connection: ${
          (error as Error)?.message?.replaceAll(auth.credentials.password, "********************") ??
          "verify credentials"
        }`
      });
    }
  }

  // AD CS rejects an unknown CA name with E_INVALIDARG, so listing templates proves both the gateway/creds and the name.
  private async assertCaIsReachable(caName: string, wasDiscovered: boolean): Promise<void> {
    try {
      await this.execute<AdcsTemplatesResult>({ endpoint: "/v1/templates", caName });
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
  }

  private static buildAdcsRequestAuth(
    auth: TADCSConnectionAuth
  ): Pick<AdcsRpcRequestBody, "authMethod" | "username" | "password" | "realm" | "kdcAddress" | "spn"> {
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
  }

  // The gateway drops a DOMAIN\ prefix or UPN suffix and signs in as <name>@<realm>, so another domain's name would
  // silently name a different account. The NetBIOS domain name differs from the realm, so a prefix can't be compared.
  private static assertKerberosUsernameMatchesRealm(username: string, realm: string) {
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
  }
}
