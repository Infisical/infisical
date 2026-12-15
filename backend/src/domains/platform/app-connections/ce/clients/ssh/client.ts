import net from "net";
import RE2 from "re2";
import { Client, ConnectConfig } from "ssh2";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  SshExecAuthMethod,
  SshExecCredentials,
  SshExecResult,
  TGatewayConnectionService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { logger } from "@app/lib/logger";
import { blockLocalAndPrivateIpAddresses, lookupFromCheckedAddresses } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { SshConnectionMethod } from "../../models/providers/ssh/ssh-connection-enums";
import { TSshConnectionConfig } from "../../models/providers/ssh/ssh-connection-types";

export const SSH_SERVER_HOST_KEY_ALGORITHMS = [
  "rsa-sha2-512",
  "rsa-sha2-256",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp521"
] as const;

export type TSshServerHostKeyAlgorithm = (typeof SSH_SERVER_HOST_KEY_ALGORITHMS)[number];

const NEGOTIABLE_KEY_TYPES = new Set(["ssh-rsa", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp521"]);

const WHITESPACE = new RE2("\\s+");
const BASE64 = new RE2("^[A-Za-z0-9+/]+={0,2}$");

export type TKnownHostKey = { keyType: string; key: Buffer };

export const KNOWN_HOST_KEY_EXAMPLE = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQAB...";

export const parseKnownHostKeys = (value: string): TKnownHostKey[] => {
  const keys: TKnownHostKey[] = [];

  value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .forEach((line) => {
      const parts = line.split(WHITESPACE).filter((part) => part.length > 0);
      const typeIndex = parts.findIndex((part) => part.startsWith("ssh-") || part.startsWith("ecdsa-"));

      if (typeIndex === -1 || !parts[typeIndex + 1]) {
        throw new RuleViolationError({
          message: `'${line.slice(0, 60)}' is not an SSH host key. Paste the output of 'ssh-keyscan <host>', for example '${KNOWN_HOST_KEY_EXAMPLE}'.`
        });
      }

      const keyType = parts[typeIndex];
      const encoded = parts[typeIndex + 1];

      if (!BASE64.test(encoded)) {
        throw new RuleViolationError({
          message: `The ${keyType} host key is not valid base64. Paste the output of 'ssh-keyscan <host>' without editing it.`
        });
      }

      keys.push({ keyType, key: Buffer.from(encoded, "base64") });
    });

  if (!keys.length) {
    throw new RuleViolationError({
      message: `No SSH host key found. Paste the output of 'ssh-keyscan <host>', for example '${KNOWN_HOST_KEY_EXAMPLE}'.`
    });
  }

  return keys;
};

export const assertKnownHostKeysAreNegotiable = (keys: TKnownHostKey[]) => {
  if (keys.some(({ keyType }) => NEGOTIABLE_KEY_TYPES.has(keyType))) return;

  const listed = [...new Set(keys.map(({ keyType }) => keyType))].join(", ");
  throw new RuleViolationError({
    message: `The host keys provided are ${listed}, and this sync negotiates ${[...NEGOTIABLE_KEY_TYPES].join(", ")}. Paste the full output of 'ssh-keyscan <host>' so a key this sync can negotiate is included.`
  });
};

export const isKnownHostKeysValid = (value: string): boolean => {
  try {
    assertKnownHostKeysAreNegotiable(parseKnownHostKeys(value));
    return true;
  } catch {
    return false;
  }
};

export const presentedKeyMatchesKnownHosts = (presented: Buffer, expected: string): boolean =>
  parseKnownHostKeys(expected).some(({ key }) => key.equals(presented));

export const negotiableAlgorithmsForKnownHosts = (expected: string): TSshServerHostKeyAlgorithm[] => {
  const trusted = new Set(parseKnownHostKeys(expected).map(({ keyType }) => keyType));
  return SSH_SERVER_HOST_KEY_ALGORITHMS.filter((algorithm) =>
    algorithm.startsWith("rsa-sha2-") || algorithm === "ssh-rsa" ? trusted.has("ssh-rsa") : trusted.has(algorithm)
  );
};

export const describeKeyType = (presented: Buffer): string => {
  const nameLength = presented.readUInt32BE(0);
  return nameLength > 0 && nameLength < 64 ? presented.subarray(4, 4 + nameLength).toString("ascii") : "unknown";
};

const SSH_TIMEOUT = 50_000;
const SSH_RETRY_DELAY = 5_000;
const SSH_MAX_RETRIES = 2;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export type TSshConnectionOptions = {
  expectedHostKeys?: string;
  maxRetries?: number;
  retryDelay?: number;
  targetAddresses?: string[];
};

export const sshConnectionOption = () => {
  return {
    name: "SSH" as const,
    app: AppConnectionProvider.SSH as const,
    methods: Object.values(SshConnectionMethod) as [SshConnectionMethod.Password, SshConnectionMethod.SshKey]
  };
};

const attemptSshConnection = (
  credentials: TSshConnectionConfig,
  targetHost: string,
  targetPort: number,
  expectedHostKeys?: string,
  targetAddresses?: string[]
): Promise<Client> => {
  return new Promise((resolve, reject) => {
    const client = new Client();

    let hostKeyRejected = false;
    let presentedKeyType: string | undefined;

    const connectConfig: ConnectConfig = {
      host: targetHost,
      port: targetPort,
      readyTimeout: SSH_TIMEOUT,
      tryKeyboard: false,
      ...(expectedHostKeys
        ? {
            hostVerifier: (hostKey: Buffer) => {
              const matches = presentedKeyMatchesKnownHosts(hostKey, expectedHostKeys);
              if (!matches) {
                hostKeyRejected = true;
                presentedKeyType = describeKeyType(hostKey);
              }
              return matches;
            }
          }
        : {}),
      algorithms: {
        serverHostKey: expectedHostKeys
          ? negotiableAlgorithmsForKnownHosts(expectedHostKeys)
          : [...SSH_SERVER_HOST_KEY_ALGORITHMS]
      }
    };

    client.on("error", (err: Error) => {
      client.destroy();
      if (hostKeyRejected) {
        reject(
          new Error(
            `SSH Error: the ${presentedKeyType} host key presented by ${credentials.credentials.host} is not one of this sync's trusted host keys, so no credential was sent. Either the host was rebuilt and its keys need re-reading, or this is not the host you expect.`
          )
        );
        return;
      }
      if (err instanceof Error) {
        if (
          err.message.includes("authentication") ||
          err.message.includes("All configured authentication methods failed") ||
          err.message.includes("publickey")
        ) {
          reject(new Error("SSH Error: Account credentials invalid."));
          return;
        }

        if (err.message === "Connection timeout") {
          reject(new Error("SSH Error: Connection timeout. Verify that the SSH server is reachable"));
          return;
        }
      }

      reject(new Error(`SSH Error: ${err.message}`));
    });

    client.on("ready", () => {
      resolve(client);
    });

    client.on("timeout", () => {
      client.destroy();
      reject(new Error("SSH Connection Timeout"));
    });

    switch (credentials.method) {
      case SshConnectionMethod.Password: {
        const { credentials: inputCredentials } = credentials;
        connectConfig.username = inputCredentials.username;
        connectConfig.password = inputCredentials.password;
        break;
      }
      case SshConnectionMethod.SshKey: {
        const { credentials: inputCredentials } = credentials;
        connectConfig.username = inputCredentials.username;
        connectConfig.privateKey = inputCredentials.privateKey;
        if (inputCredentials.passphrase) {
          connectConfig.passphrase = inputCredentials.passphrase;
        }
        break;
      }
      default: {
        throw new ExternalSystemError({
          message: `Unhandled connection method: ${(credentials as { method: string }).method}`
        });
      }
    }

    const sock = targetAddresses?.length
      ? net.connect({ host: targetHost, port: targetPort, lookup: lookupFromCheckedAddresses(targetAddresses) })
      : undefined;
    try {
      client.connect(sock ? { ...connectConfig, sock } : connectConfig);
    } catch (err) {
      // ssh2 throws on an unusable key before it takes over the socket
      sock?.destroy();
      throw err;
    }
  });
};

const isRetryableError = (errorMessage: string): boolean => {
  const lowerMessage = errorMessage.toLowerCase();
  return lowerMessage.includes("timeout") || lowerMessage.includes("timed out");
};

export const toSshExecCredentials = (config: TSshConnectionConfig): SshExecCredentials => {
  switch (config.method) {
    case SshConnectionMethod.Password:
      return {
        authMethod: SshExecAuthMethod.Password,
        username: config.credentials.username,
        password: config.credentials.password
      };
    case SshConnectionMethod.SshKey:
      return {
        authMethod: SshExecAuthMethod.PublicKey,
        username: config.credentials.username,
        privateKey: config.credentials.privateKey,
        passphrase: config.credentials.passphrase
      };
    default:
      throw new ExternalSystemError({
        message: `Unhandled connection method: ${(config as { method: string }).method}`
      });
  }
};

const MAX_SSH_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;

export const execOverSshClient = (client: Client, command: string, timeoutMs: number): Promise<SshExecResult> =>
  new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    timer = setTimeout(
      () => finish(() => reject(new Error(`Command did not finish within ${Math.round(timeoutMs / 1000)}s`))),
      timeoutMs
    );

    client.exec(command, (err, stream) => {
      if (err) {
        finish(() => reject(err));
        return;
      }

      let stdout = "";
      let stderr = "";
      let exitCode = 0;
      const append = (current: string, chunk: Buffer) =>
        current.length >= MAX_SSH_COMMAND_OUTPUT_BYTES ? current : current + chunk.toString("utf8");

      stream.on("data", (chunk: Buffer) => {
        stdout = append(stdout, chunk);
      });
      stream.stderr.on("data", (chunk: Buffer) => {
        stderr = append(stderr, chunk);
      });
      stream.on("exit", (code: number | null) => {
        exitCode = typeof code === "number" ? code : 1;
      });
      stream.on("close", () => finish(() => resolve({ stdout, stderr, exitCode })));
    });
  });

type TSshGatewayConnectionService = Pick<
  TGatewayConnectionService,
  "getPlatformConnectionDetailsByGatewayId" | "withProxy"
>;

type TSshAgentGatewayConnectionService = Pick<
  TGatewayConnectionService,
  "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
>;

export type TSshClientDeps<TGatewayConnection extends TSshGatewayConnectionService = TSshGatewayConnectionService> = {
  gatewayConnectionService?: TGatewayConnection;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

/** Opens SSH sessions to one connection's host, directly or through its gateway. */
export class SshClient<TGatewayConnection extends TSshGatewayConnectionService = TSshGatewayConnectionService> {
  constructor(
    private readonly connection: TSshConnectionConfig,
    private readonly deps: TSshClientDeps<TGatewayConnection> = {}
  ) {}

  /** Connects to `targetHost`:`targetPort` with this connection's credentials. The caller destroys the client. */
  async connect(targetHost: string, targetPort: number, options?: TSshConnectionOptions): Promise<Client> {
    const maxRetries = options?.maxRetries ?? SSH_MAX_RETRIES;
    const retryDelay = options?.retryDelay ?? SSH_RETRY_DELAY;

    let lastError: Error | null = null;

    // eslint-disable-next-line no-await-in-loop -- Intentional sequential retry logic
    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      try {
        logger.info(`[host=${targetHost}] [port=${targetPort}] SSH connection attempt ${attempt}/${maxRetries}`);
        // eslint-disable-next-line no-await-in-loop
        const client = await attemptSshConnection(
          this.connection,
          targetHost,
          targetPort,
          options?.expectedHostKeys,
          options?.targetAddresses
        );
        if (attempt > 1) {
          logger.info(`[host=${targetHost}] [port=${targetPort}] SSH connection succeeded on attempt ${attempt}`);
        }
        return client;
      } catch (error) {
        lastError = error as Error;
        const errorMessage = lastError.message ?? "";

        logger.info(
          `[host=${targetHost}] [port=${targetPort}] SSH connection attempt ${attempt} failed: ${errorMessage}`
        );

        if (!isRetryableError(errorMessage)) {
          throw lastError;
        }

        if (attempt < maxRetries) {
          logger.info(`[host=${targetHost}] [port=${targetPort}] Retrying SSH connection in ${retryDelay}ms`);
          // eslint-disable-next-line no-await-in-loop
          await delay(retryDelay);
        }
      }
    }

    throw lastError ?? new Error("SSH connection failed after all retries");
  }

  /**
   * Runs `operation` with the host and port to dial: the gateway's local proxy when the connection uses one,
   * otherwise the host itself and its checked addresses.
   */
  async executeWithPotentialGateway<T>(
    operation: (targetHost: string, targetPort: number, targetAddresses?: string[]) => Promise<T>
  ): Promise<T> {
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;
    const { gatewayId: directGatewayId, gatewayPoolId, credentials } = this.connection;

    if (gatewayPoolId && !gatewayRoutingService) {
      throw new ExternalSystemError({
        message: "Pool-backed connections require gatewayRoutingService at the call site"
      });
    }
    const gatewayId =
      gatewayPoolId && gatewayRoutingService
        ? await gatewayRoutingService.resolveEffectiveGatewayId({ gatewayId: directGatewayId, gatewayPoolId })
        : directGatewayId;

    if (gatewayId) {
      if (!gatewayConnectionService) {
        throw new ExternalSystemError({
          message: "Gateway-backed connections require gatewayConnectionService at the call site"
        });
      }

      await blockLocalAndPrivateIpAddresses(`ssh://${credentials.host}:${credentials.port}`, true);

      const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
        gatewayId,
        targetHost: credentials.host,
        targetPort: credentials.port
      });

      if (!platformConnectionDetails) {
        throw new RuleViolationError({
          message: "Unable to connect to gateway, no platform connection details found"
        });
      }

      return gatewayConnectionService.withProxy(
        async (proxyPort) => {
          return operation("localhost", proxyPort);
        },
        {
          protocol: GatewayProxyProtocol.Tcp,
          ...platformConnectionDetails
        }
      );
    }

    // Non-gateway path - direct connection
    const targetAddresses = await blockLocalAndPrivateIpAddresses(
      `ssh://${credentials.host}:${credentials.port}`,
      false
    );
    return operation(credentials.host, credentials.port, targetAddresses);
  }

  /** Connects, runs `operation` on the session and destroys it. */
  async execute<T>(operation: (client: Client) => Promise<T>, options?: TSshConnectionOptions): Promise<T> {
    return this.executeWithPotentialGateway(async (targetHost, targetPort, targetAddresses) => {
      const client = await this.connect(targetHost, targetPort, { ...options, targetAddresses });
      try {
        return await operation(client);
      } finally {
        client.destroy();
      }
    });
  }

  async executeCommand(
    this: SshClient<TSshAgentGatewayConnectionService>,
    args: { command: string; timeoutMs: number },
    options?: TSshConnectionOptions
  ): Promise<SshExecResult> {
    if (!options?.expectedHostKeys) return this.executeCommandViaGateway(args);

    return this.execute((client) => execOverSshClient(client, args.command, args.timeoutMs), options);
  }

  async validateCredentials() {
    const { credentials } = this.connection;
    logger.info(
      `[host=${credentials.host}] [port=${credentials.port}] SSH connection validation: Attempting connection`
    );

    try {
      await this.executeWithPotentialGateway(async (targetHost, targetPort, targetAddresses) => {
        logger.info(`[host=${targetHost}] [port=${targetPort}] SSH connection validation: Connecting`);
        const client = await this.connect(targetHost, targetPort, { targetAddresses });
        logger.info(`[host=${targetHost}] [port=${targetPort}] SSH connection validation: Connection successful`);
        client.destroy();
      });

      return this.connection.credentials;
    } catch (error) {
      const errorMessage = (error as Error)?.message ?? "";
      logger.info(
        `[host=${credentials.host}] [port=${credentials.port}] SSH connection validation failed: ${errorMessage}`
      );

      throw new RuleViolationError({
        message: `Unable to validate connection: ${errorMessage || "verify credentials"}`
      });
    }
  }

  private async executeCommandViaGateway(
    this: SshClient<TSshAgentGatewayConnectionService>,
    args: { command: string; timeoutMs: number }
  ): Promise<SshExecResult> {
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;
    const { gatewayId: directGatewayId, gatewayPoolId, credentials } = this.connection;

    if (gatewayPoolId && !gatewayRoutingService) {
      throw new ExternalSystemError({
        message: "Pool-backed connections require gatewayRoutingService at the call site"
      });
    }

    const gatewayId =
      gatewayPoolId && gatewayRoutingService
        ? await gatewayRoutingService.resolveEffectiveGatewayId({ gatewayId: directGatewayId, gatewayPoolId })
        : directGatewayId;

    if (!gatewayId) {
      throw new RuleViolationError({
        message: "Running a command on the host requires the SSH connection to use a gateway."
      });
    }
    if (!gatewayConnectionService) {
      throw new ExternalSystemError({
        message: "Gateway-backed commands require gatewayConnectionService at the call site"
      });
    }

    await blockLocalAndPrivateIpAddresses(`ssh://${credentials.host}:${credentials.port}`, true);

    const connectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: credentials.host,
      targetPort: credentials.port
    });
    if (!connectionDetails) {
      throw new RuleViolationError({ message: "Unable to connect to gateway, no platform connection details found" });
    }

    const response = await gatewayConnectionService.withProxy(
      async (proxyPort) =>
        gatewayConnectionService.agent.sshExec({
          port: proxyPort,
          command: args.command,
          credentials: toSshExecCredentials(this.connection),
          timeoutMs: args.timeoutMs
        }),
      {
        protocol: GatewayProxyProtocol.Discovery,
        ...connectionDetails
      }
    );

    if (!response.ok) {
      throw new RuleViolationError({ message: response.errorMessage });
    }
    return response.result;
  }
}
