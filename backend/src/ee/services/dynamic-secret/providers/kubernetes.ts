import { AxiosError, AxiosRequestConfig, AxiosResponse, isAxiosError } from "axios";
import https from "https";

import { TDynamicSecrets } from "@app/db/schemas";
import { request } from "@app/lib/config/request";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { sanitizeString } from "@app/lib/fn";
import { getMissingGatewayMessage } from "@app/lib/gateway-v2/gateway-errors";
import { withGatewayV2Proxy } from "@app/lib/gateway-v2/gateway-v2";
import { GatewayHttpProxyActions, GatewayProxyProtocol } from "@app/lib/gateway-v2/types";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";
import { TKubernetesTokenRequest } from "@app/services/identity-kubernetes-auth/identity-kubernetes-auth-types";

import {
  ActorIdentityAttributes,
  TDynamicSecretKubernetesLeaseConfig
} from "../../dynamic-secret-lease/dynamic-secret-lease-types";
import { TGatewayPoolServiceFactory } from "../../gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "../../gateway-v2/gateway-v2-service";
import {
  DynamicSecretKubernetesSchema,
  KubernetesAuthMethod,
  KubernetesCredentialType,
  KubernetesRoleType,
  TDynamicProviderFns
} from "./models";
import { generateUsername } from "./templateUtils";

const EXTERNAL_REQUEST_TIMEOUT = 10 * 1000;

// This value is just a placeholder. When using gateway auth method, the url is irrelevant.
const GATEWAY_AUTH_DEFAULT_URL = "https://kubernetes.default.svc.cluster.local";

type TKubernetesHttpClient = {
  get: (url: string, config: AxiosRequestConfig) => Promise<AxiosResponse>;
  post: <T = unknown>(url: string, data: unknown, config: AxiosRequestConfig) => Promise<AxiosResponse<T>>;
  delete: (url: string, config: AxiosRequestConfig) => Promise<AxiosResponse>;
};

// Without a gateway, requests go through safeRequest, which connects to the address it checked, so a DNS answer that
// changes after the check can't send the cluster token to an internal address. safeRequest builds its own agent, so
// the CA settings go in as options instead of the agent the callbacks pass.
const buildDirectClient = (inputs: {
  ca?: string;
  sslEnabled: boolean;
  sslRejectUnauthorized: boolean;
}): TKubernetesHttpClient => {
  const tlsOptions =
    inputs.ca && inputs.sslEnabled ? { ca: inputs.ca, rejectUnauthorized: inputs.sslRejectUnauthorized } : {};
  return {
    get: (url, { httpsAgent, ...config }) => safeRequest.get(url, { ...config, ...tlsOptions }),
    post: (url, data, { httpsAgent, ...config }) => safeRequest.post(url, data, { ...config, ...tlsOptions }),
    delete: (url, { httpsAgent, ...config }) => safeRequest.delete(url, { ...config, ...tlsOptions })
  };
};

type TKubernetesProviderDTO = {
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">;
  gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">;
};

export const KubernetesProvider = ({
  gatewayV2Service,
  gatewayPoolService
}: TKubernetesProviderDTO): TDynamicProviderFns => {
  const validateProviderInputs = async (inputs: unknown) => {
    const providerInputs = await DynamicSecretKubernetesSchema.parseAsync(inputs);
    if (!providerInputs.gatewayId && !providerInputs.gatewayPoolId && providerInputs.url) {
      await blockLocalAndPrivateIpAddresses(providerInputs.url);
    }

    return providerInputs;
  };

  const $gatewayProxyWrapper = async <T>(
    inputs: {
      gatewayId: string;
      targetHost: string;
      targetPort: number;
      httpsAgent?: https.Agent;
      reviewTokenThroughGateway: boolean;
    },
    gatewayCallback: (
      host: string,
      port: number,
      httpsAgent: https.Agent | undefined,
      kubeApi: TKubernetesHttpClient
    ) => Promise<T>
  ): Promise<T> => {
    const gatewayV2ConnectionDetails = await gatewayV2Service.getPlatformConnectionDetailsByGatewayId({
      gatewayId: inputs.gatewayId,
      targetHost: inputs.targetHost,
      targetPort: inputs.targetPort
    });
    // Falling through here would silently bypass the gateway this dynamic secret is pinned to
    // and dial the Kubernetes API server from the platform instead.
    if (!gatewayV2ConnectionDetails) {
      throw new NotFoundError({ message: getMissingGatewayMessage(inputs.gatewayId) });
    }

    const callbackResult = await withGatewayV2Proxy(
      async (port) => {
        // Needs to be https protocol or the kubernetes API server will fail with "Client sent an HTTP request to an HTTPS server"
        return gatewayCallback(
          inputs.reviewTokenThroughGateway ? "http://localhost" : "https://localhost",
          port,
          inputs.httpsAgent,
          request
        );
      },
      {
        ...gatewayV2ConnectionDetails,
        protocol: inputs.reviewTokenThroughGateway ? GatewayProxyProtocol.Http : GatewayProxyProtocol.Tcp,
        httpsAgent: inputs.httpsAgent
      }
    );

    return callbackResult;
  };

  const validateConnection = async (inputs: unknown) => {
    const providerInputs = await validateProviderInputs(inputs);

    // We create a basic username as this is for testing purposes.
    const serviceAccountName = await generateUsername("{{randomUsername}}", {
      decryptedDynamicSecretInputs: null,
      dynamicSecret: null,
      identity: null,

      usernameLowercase: true,
      usernameLength: 10,
      usernamePrefix: "dynamic-secret-sa-"
    });

    const serviceAccountDynamicCallback = async (
      host: string,
      port: number,
      httpsAgent: https.Agent | undefined,
      kubeApi: TKubernetesHttpClient
    ) => {
      if (providerInputs.credentialType !== KubernetesCredentialType.Dynamic) {
        throw new Error("invalid callback");
      }

      const baseUrl = port ? `${host}:${port}` : host;
      const roleBindingName = `${serviceAccountName}-role-binding`;

      const namespaces = providerInputs.namespace.split(",").map((namespace) => namespace.trim());

      // Test each namespace sequentially instead of in parallel to simplify cleanup
      for await (const namespace of namespaces) {
        try {
          // 1. Create a test service account
          await kubeApi.post(
            `${baseUrl}/api/v1/namespaces/${namespace}/serviceaccounts`,
            {
              metadata: {
                name: serviceAccountName,
                namespace
              }
            },
            {
              headers: {
                "Content-Type": "application/json",
                ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
                  ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
                  : { Authorization: `Bearer ${providerInputs.clusterToken}` })
              },
              ...(providerInputs.authMethod === KubernetesAuthMethod.Api
                ? {
                    httpsAgent
                  }
                : {}),
              signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
              timeout: EXTERNAL_REQUEST_TIMEOUT
            }
          );

          // 2. Create a test role binding
          const roleBindingUrl =
            providerInputs.roleType === KubernetesRoleType.ClusterRole
              ? `${baseUrl}/apis/rbac.authorization.k8s.io/v1/clusterrolebindings`
              : `${baseUrl}/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings`;

          const roleBindingMetadata = {
            name: roleBindingName,
            ...(providerInputs.roleType !== KubernetesRoleType.ClusterRole && { namespace })
          };

          await kubeApi.post(
            roleBindingUrl,
            {
              metadata: roleBindingMetadata,
              roleRef: {
                kind: providerInputs.roleType === KubernetesRoleType.ClusterRole ? "ClusterRole" : "Role",
                name: providerInputs.role,
                apiGroup: "rbac.authorization.k8s.io"
              },
              subjects: [
                {
                  kind: "ServiceAccount",
                  name: serviceAccountName,
                  namespace
                }
              ]
            },
            {
              headers: {
                "Content-Type": "application/json",
                ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
                  ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
                  : { Authorization: `Bearer ${providerInputs.clusterToken}` })
              },
              ...(providerInputs.authMethod === KubernetesAuthMethod.Api
                ? {
                    httpsAgent
                  }
                : {}),
              signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
              timeout: EXTERNAL_REQUEST_TIMEOUT
            }
          );

          // 3. Request a token for the test service account
          await kubeApi.post(
            `${baseUrl}/api/v1/namespaces/${namespace}/serviceaccounts/${serviceAccountName}/token`,
            {
              spec: {
                expirationSeconds: 600, // 10 minutes
                ...(providerInputs.audiences?.length ? { audiences: providerInputs.audiences } : {})
              }
            },
            {
              headers: {
                "Content-Type": "application/json",
                ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
                  ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
                  : { Authorization: `Bearer ${providerInputs.clusterToken}` })
              },
              ...(providerInputs.authMethod === KubernetesAuthMethod.Api
                ? {
                    httpsAgent
                  }
                : {}),
              signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
              timeout: EXTERNAL_REQUEST_TIMEOUT
            }
          );

          // 4. Cleanup: delete role binding and service account
          if (providerInputs.roleType === KubernetesRoleType.Role) {
            await kubeApi.delete(
              `${baseUrl}/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings/${roleBindingName}`,
              {
                headers: {
                  "Content-Type": "application/json",
                  ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
                    ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
                    : { Authorization: `Bearer ${providerInputs.clusterToken}` })
                },
                ...(providerInputs.authMethod === KubernetesAuthMethod.Api
                  ? {
                      httpsAgent
                    }
                  : {}),
                signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
                timeout: EXTERNAL_REQUEST_TIMEOUT
              }
            );
          } else {
            await kubeApi.delete(
              `${baseUrl}/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/${roleBindingName}`,
              {
                headers: {
                  "Content-Type": "application/json",
                  ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
                    ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
                    : { Authorization: `Bearer ${providerInputs.clusterToken}` })
                },
                ...(providerInputs.authMethod === KubernetesAuthMethod.Api
                  ? {
                      httpsAgent
                    }
                  : {}),
                signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
                timeout: EXTERNAL_REQUEST_TIMEOUT
              }
            );
          }

          await kubeApi.delete(`${baseUrl}/api/v1/namespaces/${namespace}/serviceaccounts/${serviceAccountName}`, {
            headers: {
              "Content-Type": "application/json",
              ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
                ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
                : { Authorization: `Bearer ${providerInputs.clusterToken}` })
            },
            ...(providerInputs.authMethod === KubernetesAuthMethod.Api
              ? {
                  httpsAgent
                }
              : {}),
            signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
            timeout: EXTERNAL_REQUEST_TIMEOUT
          });
        } catch (error) {
          const cleanupInfo = `You may need to manually clean up the following resources in namespace "${namespace}": Service Account - ${serviceAccountName}, ${providerInputs.roleType === KubernetesRoleType.Role ? "Role" : "Cluster Role"} Binding - ${roleBindingName}.`;
          let mainErrorMessage = "Unknown error";
          if (error instanceof AxiosError) {
            mainErrorMessage = (error.response?.data as { message: string })?.message;
          } else if (error instanceof Error) {
            mainErrorMessage = error.message;
          }

          throw new Error(`${mainErrorMessage}. ${cleanupInfo}`);
        }
      }
    };

    const serviceAccountStaticCallback = async (
      host: string,
      port: number,
      httpsAgent: https.Agent | undefined,
      kubeApi: TKubernetesHttpClient
    ) => {
      if (providerInputs.credentialType !== KubernetesCredentialType.Static) {
        throw new Error("invalid callback");
      }

      const baseUrl = port ? `${host}:${port}` : host;

      await kubeApi.get(
        `${baseUrl}/api/v1/namespaces/${providerInputs.namespace}/serviceaccounts/${providerInputs.serviceAccountName}`,
        {
          headers: {
            "Content-Type": "application/json",
            ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
              ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
              : { Authorization: `Bearer ${providerInputs.clusterToken}` })
          },
          ...(providerInputs.authMethod === KubernetesAuthMethod.Api
            ? {
                httpsAgent
              }
            : {}),
          signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
          timeout: EXTERNAL_REQUEST_TIMEOUT
        }
      );
    };

    const rawUrl =
      providerInputs.authMethod === KubernetesAuthMethod.Gateway ? GATEWAY_AUTH_DEFAULT_URL : providerInputs.url || "";
    const url = new URL(rawUrl);
    const k8sGatewayHost = url.hostname;
    const k8sPort = url.port ? Number(url.port) : 443;
    const k8sHost = `${url.protocol}//${url.hostname}`;

    try {
      const httpsAgent =
        providerInputs.ca && providerInputs.sslEnabled
          ? new https.Agent({
              ca: providerInputs.ca,
              rejectUnauthorized: providerInputs.sslRejectUnauthorized
            })
          : undefined;

      const effectiveGatewayId = await gatewayPoolService.resolveEffectiveGatewayId(providerInputs);
      if (effectiveGatewayId) {
        if (providerInputs.authMethod === KubernetesAuthMethod.Gateway) {
          await $gatewayProxyWrapper(
            {
              gatewayId: effectiveGatewayId,
              targetHost: k8sHost,
              targetPort: k8sPort,
              httpsAgent,
              reviewTokenThroughGateway: true
            },
            providerInputs.credentialType === KubernetesCredentialType.Static
              ? serviceAccountStaticCallback
              : serviceAccountDynamicCallback
          );
        } else {
          await $gatewayProxyWrapper(
            {
              gatewayId: effectiveGatewayId,
              targetHost: k8sGatewayHost,
              targetPort: k8sPort,
              httpsAgent,
              reviewTokenThroughGateway: false
            },
            providerInputs.credentialType === KubernetesCredentialType.Static
              ? serviceAccountStaticCallback
              : serviceAccountDynamicCallback
          );
        }
      } else if (providerInputs.credentialType === KubernetesCredentialType.Static) {
        await serviceAccountStaticCallback(k8sHost, k8sPort, httpsAgent, buildDirectClient(providerInputs));
      } else {
        await serviceAccountDynamicCallback(k8sHost, k8sPort, httpsAgent, buildDirectClient(providerInputs));
      }

      return true;
    } catch (error) {
      let errorMessage = error instanceof Error ? error.message : "Unknown error";
      if (isAxiosError(error)) {
        if (error.response) {
          let { message } = error.response.data as unknown as { message?: string };

          if (!message && typeof error.response.data === "string") {
            message = error.response.data;
          }

          if (message) {
            errorMessage = message;
          }
        }
      }

      const sanitizedErrorMessage = sanitizeString({
        unsanitizedString: errorMessage,
        tokens: [providerInputs.clusterToken || ""]
      });
      throw new BadRequestError({
        message: `Failed to connect with provider: ${sanitizedErrorMessage}`
      });
    }
  };

  const create = async ({
    inputs,
    expireAt,
    usernameTemplate,
    identity,
    dynamicSecret,
    config
  }: {
    inputs: unknown;
    expireAt: number;
    usernameTemplate?: string | null;
    identity: ActorIdentityAttributes;
    dynamicSecret: TDynamicSecrets;
    config?: TDynamicSecretKubernetesLeaseConfig;
  }) => {
    const providerInputs = await validateProviderInputs(inputs);

    const serviceAccountName = await generateUsername(usernameTemplate, {
      decryptedDynamicSecretInputs: inputs,
      dynamicSecret,
      identity,

      usernameLowercase: true,
      usernameLength: 10,
      usernamePrefix: "dynamic-secret-sa-"
    });

    const serviceAccountDynamicCallback = async (
      host: string,
      port: number,
      httpsAgent: https.Agent | undefined,
      kubeApi: TKubernetesHttpClient
    ) => {
      if (providerInputs.credentialType !== KubernetesCredentialType.Dynamic) {
        throw new Error("invalid callback");
      }

      const baseUrl = port ? `${host}:${port}` : host;
      const roleBindingName = `${serviceAccountName}-role-binding`;
      const allowedNamespaces = providerInputs.namespace.split(",").map((namespace) => namespace.trim());

      if (config?.namespace && !allowedNamespaces?.includes(config?.namespace)) {
        throw new BadRequestError({
          message: `Namespace ${config?.namespace} is not allowed. Allowed namespaces: ${allowedNamespaces?.join(", ")}`
        });
      }

      const namespace = config?.namespace || allowedNamespaces[0];
      if (!namespace) {
        throw new BadRequestError({
          message: "No namespace provided"
        });
      }

      // 1. Create the service account
      await kubeApi.post(
        `${baseUrl}/api/v1/namespaces/${namespace}/serviceaccounts`,
        {
          metadata: {
            name: serviceAccountName,
            namespace
          }
        },
        {
          headers: {
            "Content-Type": "application/json",
            ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
              ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
              : { Authorization: `Bearer ${providerInputs.clusterToken}` })
          },
          ...(providerInputs.authMethod === KubernetesAuthMethod.Api
            ? {
                httpsAgent
              }
            : {}),
          signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
          timeout: EXTERNAL_REQUEST_TIMEOUT
        }
      );

      // 2. Create the role binding
      const roleBindingUrl =
        providerInputs.roleType === KubernetesRoleType.ClusterRole
          ? `${baseUrl}/apis/rbac.authorization.k8s.io/v1/clusterrolebindings`
          : `${baseUrl}/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings`;

      const roleBindingMetadata = {
        name: roleBindingName,
        ...(providerInputs.roleType !== KubernetesRoleType.ClusterRole && { namespace })
      };

      await kubeApi.post(
        roleBindingUrl,
        {
          metadata: roleBindingMetadata,
          roleRef: {
            kind: providerInputs.roleType === KubernetesRoleType.ClusterRole ? "ClusterRole" : "Role",
            name: providerInputs.role,
            apiGroup: "rbac.authorization.k8s.io"
          },
          subjects: [
            {
              kind: "ServiceAccount",
              name: serviceAccountName,
              namespace
            }
          ]
        },
        {
          headers: {
            "Content-Type": "application/json",
            ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
              ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
              : { Authorization: `Bearer ${providerInputs.clusterToken}` })
          },
          ...(providerInputs.authMethod === KubernetesAuthMethod.Api
            ? {
                httpsAgent
              }
            : {}),
          signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
          timeout: EXTERNAL_REQUEST_TIMEOUT
        }
      );

      // 3. Request a token for the service account
      const res = await kubeApi.post<TKubernetesTokenRequest>(
        `${baseUrl}/api/v1/namespaces/${namespace}/serviceaccounts/${serviceAccountName}/token`,
        {
          spec: {
            expirationSeconds: Math.floor((expireAt - Date.now()) / 1000),
            ...(providerInputs.audiences?.length ? { audiences: providerInputs.audiences } : {})
          }
        },
        {
          headers: {
            "Content-Type": "application/json",
            ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
              ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
              : { Authorization: `Bearer ${providerInputs.clusterToken}` })
          },
          ...(providerInputs.authMethod === KubernetesAuthMethod.Api
            ? {
                httpsAgent
              }
            : {}),
          signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
          timeout: EXTERNAL_REQUEST_TIMEOUT
        }
      );

      return { ...res.data, serviceAccountName };
    };

    const tokenRequestStaticCallback = async (
      host: string,
      port: number,
      httpsAgent: https.Agent | undefined,
      kubeApi: TKubernetesHttpClient
    ) => {
      if (providerInputs.credentialType !== KubernetesCredentialType.Static) {
        throw new Error("invalid callback");
      }

      if (config?.namespace && config.namespace !== providerInputs.namespace) {
        throw new BadRequestError({
          message: `Namespace ${config?.namespace} is not allowed. Allowed namespace: ${providerInputs.namespace}.`
        });
      }

      const baseUrl = port ? `${host}:${port}` : host;

      const res = await kubeApi.post<TKubernetesTokenRequest>(
        `${baseUrl}/api/v1/namespaces/${providerInputs.namespace}/serviceaccounts/${providerInputs.serviceAccountName}/token`,
        {
          spec: {
            expirationSeconds: Math.floor((expireAt - Date.now()) / 1000),
            ...(providerInputs.audiences?.length ? { audiences: providerInputs.audiences } : {})
          }
        },
        {
          headers: {
            "Content-Type": "application/json",
            ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
              ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
              : { Authorization: `Bearer ${providerInputs.clusterToken}` })
          },
          ...(providerInputs.authMethod === KubernetesAuthMethod.Api
            ? {
                httpsAgent
              }
            : {}),
          signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
          timeout: EXTERNAL_REQUEST_TIMEOUT
        }
      );

      return { ...res.data, serviceAccountName: providerInputs.serviceAccountName };
    };

    const rawUrl =
      providerInputs.authMethod === KubernetesAuthMethod.Gateway ? GATEWAY_AUTH_DEFAULT_URL : providerInputs.url || "";
    const url = new URL(rawUrl);
    const k8sHost = `${url.protocol}//${url.hostname}`;
    const k8sGatewayHost = url.hostname;
    const k8sPort = url.port ? Number(url.port) : 443;

    try {
      let tokenData;

      const httpsAgent =
        providerInputs.ca && providerInputs.sslEnabled
          ? new https.Agent({
              ca: providerInputs.ca,
              rejectUnauthorized: providerInputs.sslRejectUnauthorized
            })
          : undefined;

      const effectiveGatewayId = await gatewayPoolService.resolveEffectiveGatewayId(providerInputs);
      if (effectiveGatewayId) {
        if (providerInputs.authMethod === KubernetesAuthMethod.Gateway) {
          tokenData = await $gatewayProxyWrapper(
            {
              gatewayId: effectiveGatewayId,
              targetHost: k8sHost,
              targetPort: k8sPort,
              httpsAgent,
              reviewTokenThroughGateway: true
            },
            providerInputs.credentialType === KubernetesCredentialType.Static
              ? tokenRequestStaticCallback
              : serviceAccountDynamicCallback
          );
        } else {
          tokenData = await $gatewayProxyWrapper(
            {
              gatewayId: effectiveGatewayId,
              targetHost: k8sGatewayHost,
              targetPort: k8sPort,
              httpsAgent,
              reviewTokenThroughGateway: false
            },
            providerInputs.credentialType === KubernetesCredentialType.Static
              ? tokenRequestStaticCallback
              : serviceAccountDynamicCallback
          );
        }
      } else {
        tokenData =
          providerInputs.credentialType === KubernetesCredentialType.Static
            ? await tokenRequestStaticCallback(k8sHost, k8sPort, httpsAgent, buildDirectClient(providerInputs))
            : await serviceAccountDynamicCallback(k8sHost, k8sPort, httpsAgent, buildDirectClient(providerInputs));
      }

      return {
        entityId: tokenData.serviceAccountName,
        data: { TOKEN: tokenData.status.token }
      };
    } catch (error) {
      let errorMessage = error instanceof Error ? error.message : "Unknown error";
      if (isAxiosError(error)) {
        if (error.response) {
          let { message } = error.response.data as unknown as { message?: string };

          if (!message && typeof error.response.data === "string") {
            message = error.response.data;
          }

          if (message) {
            errorMessage = message;
          }
        }
      }

      const sanitizedErrorMessage = sanitizeString({
        unsanitizedString: errorMessage,
        tokens: [providerInputs.clusterToken || ""]
      });
      throw new BadRequestError({
        message: `Failed to create lease from provider: ${sanitizedErrorMessage}`
      });
    }
  };

  const revoke = async (
    inputs: unknown,
    entityId: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _metadata: { projectId: string },
    config?: TDynamicSecretKubernetesLeaseConfig
  ) => {
    const providerInputs = await validateProviderInputs(inputs);

    const serviceAccountDynamicCallback = async (
      host: string,
      port: number,
      httpsAgent: https.Agent | undefined,
      kubeApi: TKubernetesHttpClient
    ) => {
      if (providerInputs.credentialType !== KubernetesCredentialType.Dynamic) {
        throw new Error("invalid callback");
      }

      const baseUrl = port ? `${host}:${port}` : host;
      const roleBindingName = `${entityId}-role-binding`;

      const namespace = config?.namespace ?? providerInputs.namespace.split(",")[0].trim();

      if (providerInputs.roleType === KubernetesRoleType.Role) {
        await kubeApi.delete(
          `${baseUrl}/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings/${roleBindingName}`,
          {
            headers: {
              "Content-Type": "application/json",
              ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
                ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
                : { Authorization: `Bearer ${providerInputs.clusterToken}` })
            },
            ...(providerInputs.authMethod === KubernetesAuthMethod.Api
              ? {
                  httpsAgent
                }
              : {}),
            signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
            timeout: EXTERNAL_REQUEST_TIMEOUT
          }
        );
      } else {
        await kubeApi.delete(`${baseUrl}/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/${roleBindingName}`, {
          headers: {
            "Content-Type": "application/json",
            ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
              ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
              : { Authorization: `Bearer ${providerInputs.clusterToken}` })
          },
          ...(providerInputs.authMethod === KubernetesAuthMethod.Api
            ? {
                httpsAgent
              }
            : {}),
          signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
          timeout: EXTERNAL_REQUEST_TIMEOUT
        });
      }

      // Delete the service account
      await kubeApi.delete(`${baseUrl}/api/v1/namespaces/${namespace}/serviceaccounts/${entityId}`, {
        headers: {
          "Content-Type": "application/json",
          ...(providerInputs.authMethod === KubernetesAuthMethod.Gateway
            ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
            : { Authorization: `Bearer ${providerInputs.clusterToken}` })
        },
        ...(providerInputs.authMethod === KubernetesAuthMethod.Api
          ? {
              httpsAgent
            }
          : {}),
        signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT),
        timeout: EXTERNAL_REQUEST_TIMEOUT
      });
    };

    if (providerInputs.credentialType === KubernetesCredentialType.Dynamic) {
      try {
        const rawUrl =
          providerInputs.authMethod === KubernetesAuthMethod.Gateway
            ? GATEWAY_AUTH_DEFAULT_URL
            : providerInputs.url || "";

        const url = new URL(rawUrl);
        const k8sGatewayHost = url.hostname;
        const k8sPort = url.port ? Number(url.port) : 443;
        const k8sHost = `${url.protocol}//${url.hostname}`;

        const httpsAgent =
          providerInputs.ca && providerInputs.sslEnabled
            ? new https.Agent({
                ca: providerInputs.ca,
                rejectUnauthorized: providerInputs.sslRejectUnauthorized
              })
            : undefined;

        const effectiveGatewayId = await gatewayPoolService.resolveEffectiveGatewayId(providerInputs);
        if (effectiveGatewayId) {
          if (providerInputs.authMethod === KubernetesAuthMethod.Gateway) {
            await $gatewayProxyWrapper(
              {
                gatewayId: effectiveGatewayId,
                targetHost: k8sHost,
                targetPort: k8sPort,
                httpsAgent,
                reviewTokenThroughGateway: true
              },
              serviceAccountDynamicCallback
            );
          } else {
            await $gatewayProxyWrapper(
              {
                gatewayId: effectiveGatewayId,
                targetHost: k8sGatewayHost,
                targetPort: k8sPort,
                httpsAgent,
                reviewTokenThroughGateway: false
              },
              serviceAccountDynamicCallback
            );
          }
        } else {
          await serviceAccountDynamicCallback(k8sHost, k8sPort, httpsAgent, buildDirectClient(providerInputs));
        }
      } catch (error) {
        let errorMessage = error instanceof Error ? error.message : "Unknown error";
        if (isAxiosError(error)) {
          if (error.response) {
            let { message } = error.response.data as unknown as { message?: string };

            if (!message && typeof error.response.data === "string") {
              message = error.response.data;
            }

            if (message) {
              errorMessage = message;
            }
          }
        }

        const sanitizedErrorMessage = sanitizeString({
          unsanitizedString: errorMessage,
          tokens: [entityId, providerInputs.clusterToken || ""]
        });
        throw new BadRequestError({
          message: `Failed to revoke lease from provider: ${sanitizedErrorMessage}`
        });
      }
    }

    return { entityId };
  };

  const renew = async (_inputs: unknown, entityId: string) => {
    // No renewal necessary
    return { entityId };
  };

  return {
    validateProviderInputs,
    validateConnection,
    create,
    revoke,
    renew
  };
};
