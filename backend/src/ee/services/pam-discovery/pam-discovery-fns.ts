import ldapjs from "@infisical/ldapjs";

import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { withGatewayV2Proxy } from "@app/lib/gateway-v2/gateway-v2";
import { callPortSweep, callSshExec, SshExecCredentials } from "@app/lib/gateway-v2/ssh-rpc";
import { GatewayFailureKind } from "@app/lib/gateway-v2/test-connection-rpc";
import { GatewayProxyProtocol } from "@app/lib/gateway-v2/types";
import { callWinRmEndpoint, WinRmRpcEndpoint } from "@app/lib/gateway-v2/winrm-rpc";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { resolveDnsTcp } from "./active-directory/dns-over-dc";

type TGatewayDep = Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId">;

export const DEFAULT_WINRM_PORT = 5985;

export const getCredentialAccountIds = (credentialAccountId: string, configuration: Record<string, unknown>) => {
  const configIds = Array.isArray(configuration.credentialAccountIds)
    ? (configuration.credentialAccountIds as string[])
    : [];
  return Array.from(new Set([credentialAccountId, ...configIds]));
};

const SWEEP_RESPONSE_TIMEOUT_MS = 10 * 60 * 1000;

// runs a command on the target via the gateway's ssh-exec handler; the gateway performs the ssh login (any auth
// method, including certificates), so the backend never needs an ssh client of its own
export const sshExecWithGateway = async (
  targetHost: string,
  targetPort: number,
  gatewayId: string,
  gatewayConnectionService: TGatewayDep,
  command: string,
  credentials: SshExecCredentials,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string> => {
  const [host] = await verifyHostInputValidity({ host: targetHost, isGateway: true, isDynamicSecret: false });
  const platform = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost: host,
    targetPort
  });
  if (!platform) throw new BadRequestError({ message: "Unable to connect to gateway" });

  return withGatewayV2Proxy(
    async (proxyPort) => {
      const response = await callSshExec({ port: proxyPort, command, credentials, timeoutMs, signal });
      if (!response.ok) throw new Error(response.errorMessage);
      return response.result.stdout;
    },
    {
      protocol: GatewayProxyProtocol.Discovery,
      ...platform
    }
  );
};

// opens a gateway TCP proxy to targetHost:targetPort and runs the operation against the local proxy port
export const executeWithGateway = async <T>(
  targetHost: string,
  targetPort: number,
  gatewayId: string,
  gatewayConnectionService: TGatewayDep,
  operation: (proxyPort: number) => Promise<T>
): Promise<T> => {
  const [host] = await verifyHostInputValidity({ host: targetHost, isGateway: true, isDynamicSecret: false });
  const platform = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost: host,
    targetPort
  });
  if (!platform) throw new BadRequestError({ message: "Unable to connect to gateway" });

  return withGatewayV2Proxy((proxyPort) => operation(proxyPort), {
    protocol: GatewayProxyProtocol.Tcp,
    ...platform
  });
};

// Resolve hostnames to IPs via the DC's DNS at rotation-sync time, so a machine is targeted by a fresh IP
// (a scan-time snapshot can go stale via DHCP). Never throws; unresolved hosts are absent from the map.
export const resolveHostsViaDcDns = async (
  hostnames: string[],
  dcAddress: string,
  gatewayId: string,
  gatewayConnectionService: TGatewayDep
): Promise<Map<string, string>> => {
  if (!hostnames.length) return new Map();
  return executeWithGateway(dcAddress, 53, gatewayId, gatewayConnectionService, async (proxyPort) => {
    const resolved = new Map<string, string>();
    for (const hostname of hostnames) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const ip = await resolveDnsTcp(hostname, proxyPort);
        if (ip) resolved.set(hostname, ip);
      } catch {
        // leave unresolved; the caller falls back to a stored IP or the hostname
      }
    }
    return resolved;
  });
};

const LDAP_BIND_CHECK_TIMEOUT_MS = 15 * 1000;

// Verify a rotated domain account's password via an LDAP simple bind (needs only the credential, unlike a WinRM
// logon most service accounts lack). Returns bound/rejected; THROWS on a transport error so a blip is retried.
export const ldapBindCheckViaGateway = async (
  {
    dcAddress,
    port,
    useLdaps,
    rejectUnauthorized,
    caCert,
    tlsServerName,
    bindDn,
    password
  }: {
    dcAddress: string;
    port: number;
    useLdaps: boolean;
    rejectUnauthorized: boolean;
    caCert?: string;
    tlsServerName?: string;
    bindDn: string;
    password: string;
  },
  gatewayId: string,
  gatewayConnectionService: TGatewayDep
): Promise<boolean> => {
  // An empty password is an LDAP unauthenticated bind, which AD accepts as anonymous success, so it would
  // falsely verify a nonexistent credential. Never let an empty password count as valid.
  if (!password) return Promise.resolve(false);
  return executeWithGateway(
    dcAddress,
    port,
    gatewayId,
    gatewayConnectionService,
    (proxyPort) =>
      new Promise<boolean>((resolve, reject) => {
        const client = ldapjs.createClient({
          url: `${useLdaps ? "ldaps" : "ldap"}://localhost:${proxyPort}`,
          connectTimeout: LDAP_BIND_CHECK_TIMEOUT_MS,
          timeout: LDAP_BIND_CHECK_TIMEOUT_MS,
          ...(useLdaps && {
            tlsOptions: {
              rejectUnauthorized,
              ...getTlsServerNameOptions(tlsServerName || dcAddress),
              ...(caCert && { ca: [caCert] })
            }
          })
        });

        let settled = false;
        const finish = (run: () => void) => {
          if (settled) return;
          settled = true;
          try {
            client.unbind();
          } catch {
            // client may already be destroyed
          }
          run();
        };

        // A transport-level failure (TLS mismatch, a dropped gateway tunnel, a timeout) is NOT a credential
        // rejection. Reject so the caller can retry, rather than silently reporting a valid credential as invalid.
        client.on("error", (err) => finish(() => reject(err)));
        client.bind(bindDn, password, (err) => {
          if (!err) return finish(() => resolve(true));
          // Only an actual "invalid credentials" (LDAP result 49) proves the password is wrong. Anything else
          // (e.g. strongerAuthRequired, connection reset) is inconclusive and must not read as a bad password.
          const isAuthRejection = err.name === "InvalidCredentialsError" || (err as { code?: number }).code === 49;
          return finish(() => (isAuthRejection ? resolve(false) : reject(err)));
        });
      })
  );
};

export type TWinRmGatewayCredentials = {
  username: string;
  password: string;
  useHttps?: boolean;
  insecure?: boolean;
  caCertificate?: string;
};

// Runs one WinRM operation on the gateway: Node can't do WinRM message sealing, so the gateway owns the client
// and the backend only names a vetted operation. Targets internal hosts, so it uses the gateway host validator.
export const winrmRpcWithGateway = async <T>({
  targetHost,
  targetPort,
  gatewayId,
  gatewayConnectionService,
  endpoint,
  credentials,
  params
}: {
  targetHost: string;
  targetPort: number;
  gatewayId: string;
  gatewayConnectionService: TGatewayDep;
  endpoint: WinRmRpcEndpoint;
  credentials: TWinRmGatewayCredentials;
  params?: Record<string, unknown>;
}): Promise<T> => {
  const [host] = await verifyHostInputValidity({ host: targetHost, isGateway: true, isDynamicSecret: false });
  const platform = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost: host,
    targetPort
  });
  if (!platform) throw new BadRequestError({ message: "Unable to connect to gateway" });

  const response = await withGatewayV2Proxy(
    (proxyPort) =>
      callWinRmEndpoint<T>({
        port: proxyPort,
        endpoint,
        body: {
          username: credentials.username,
          password: credentials.password,
          params: {
            useHttps: credentials.useHttps ?? false,
            insecure: credentials.insecure ?? false,
            ...(credentials.caCertificate ? { caCertificate: credentials.caCertificate } : {}),
            ...params
          }
        }
      }),
    {
      protocol: GatewayProxyProtocol.WinRm,
      ...platform
    }
  );

  if (!response.ok) {
    const err = new BadRequestError({
      message: `WinRM gateway operation failed: ${response.errorMessage ?? ""}`
    }) as BadRequestError & { gatewayFailureKind?: GatewayFailureKind | null };
    err.gatewayFailureKind = response.kind ?? null;
    throw err;
  }
  return response.result;
};

// one gateway round-trip that TCP-probes every target and returns the reachable "host:port" set,
// so a scan can filter a whole CIDR to live hosts
export const sweepReachableTargets = async (
  targets: { host: string; port: number }[],
  gatewayId: string,
  gatewayConnectionService: TGatewayDep,
  dialTimeoutMs: number,
  signal?: AbortSignal
): Promise<Set<string>> => {
  if (!targets.length) return new Set();

  const [host] = await verifyHostInputValidity({ host: targets[0].host, isGateway: true, isDynamicSecret: false });
  const platform = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost: host,
    targetPort: targets[0].port
  });
  if (!platform) throw new BadRequestError({ message: "Unable to connect to gateway" });

  const hostPorts = targets.map((t) => `${t.host}:${t.port}`);

  return withGatewayV2Proxy(
    (proxyPort) =>
      callPortSweep({
        port: proxyPort,
        targets: hostPorts,
        dialTimeoutMs,
        responseTimeoutMs: SWEEP_RESPONSE_TIMEOUT_MS,
        signal
      }),
    {
      protocol: GatewayProxyProtocol.Discovery,
      ...platform,
      longLived: true
    }
  );
};
