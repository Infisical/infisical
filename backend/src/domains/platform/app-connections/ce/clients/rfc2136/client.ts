import net from "net";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { GatewayProxyProtocol, getMissingGatewayMessage } from "@app/domains/platform/gateway/ce/module";
import { createDnsUpdateClient, MAX_DNS_MESSAGE_LENGTH, TDnsTransport, TDnsUpdateClient } from "@app/lib/dns-update";
import { isBadRequestError, isNotFoundError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { Rfc2136ConnectionMethod } from "../../models/providers/rfc2136/rfc2136-connection-enums";
import { TRfc2136Connection } from "../../models/providers/rfc2136/rfc2136-connection-types";
import { TGatewayRequestDeps } from "../shared-gateway/gateway-request";
import { rfc2136ErrorMessage } from "./errors";

export const RFC2136_REQUEST_TIMEOUT_MS = 10_000;
const LOOPBACK_HOST = "127.0.0.1";

type TRfc2136ClientTarget = Pick<TRfc2136Connection, "credentials" | "gatewayId" | "gatewayPoolId">;

export const rfc2136ConnectionOption = () => {
  return {
    name: "DNS Server (RFC 2136)" as const,
    app: AppConnectionProvider.Rfc2136 as const,
    methods: Object.values(Rfc2136ConnectionMethod) as [Rfc2136ConnectionMethod.TsigKey]
  };
};

// One DNS message over TCP: a 2-byte length prefix each way (RFC 1035 §4.2.2), then the connection is closed.
const createTcpTransport =
  ({ host, port, abortSignal }: { host: string; port: number; abortSignal?: AbortSignal }): TDnsTransport =>
  (message) =>
    new Promise<Buffer>((resolve, reject) => {
      let received = Buffer.alloc(0);
      let settled = false;
      let onAbort = () => {};
      const socket = net.connect({ host, port });

      // socket.setTimeout only catches silence, so a server trickling bytes needs a fixed deadline too
      let deadline: NodeJS.Timeout | undefined;

      const finish = (error: Error | null, reply?: Buffer) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        abortSignal?.removeEventListener("abort", onAbort);
        socket.destroy();
        if (error) reject(error);
        else resolve(reply as Buffer);
      };

      onAbort = () => finish(new Error("the request was cancelled"));

      if (abortSignal?.aborted) {
        onAbort();
        return;
      }
      abortSignal?.addEventListener("abort", onAbort);

      const onTimeout = () => finish(new Error("the DNS server did not answer in time"));
      deadline = setTimeout(onTimeout, RFC2136_REQUEST_TIMEOUT_MS);
      socket.setTimeout(RFC2136_REQUEST_TIMEOUT_MS, onTimeout);
      socket.on("connect", () => {
        const length = Buffer.alloc(2);
        length.writeUInt16BE(message.length, 0);
        socket.write(Buffer.concat([length, message]));
      });
      socket.on("data", (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        if (received.length > MAX_DNS_MESSAGE_LENGTH + 2) {
          finish(new Error("the DNS server sent a reply larger than a DNS message can be"));
          return;
        }
        if (received.length >= 2 && received.length >= 2 + received.readUInt16BE(0)) {
          finish(null, received.subarray(2, 2 + received.readUInt16BE(0)));
        }
      });
      socket.on("error", (error: NodeJS.ErrnoException) =>
        finish(new Error(`could not connect to the DNS server (${error.code ?? error.message})`))
      );
      socket.on("close", () => finish(new Error("the DNS server closed the connection without answering")));
    });

/** Sends RFC 2136 dynamic updates, signed with one connection's TSIG key, to its DNS server. */
export class Rfc2136Client {
  constructor(
    private readonly connection: TRfc2136ClientTarget,
    private readonly deps: TGatewayRequestDeps = {}
  ) {}

  // Runs the operation with a client whose every message goes directly to the server or through one Gateway proxy.
  async execute<T>(operation: (client: TDnsUpdateClient) => Promise<T>, abortSignal?: AbortSignal): Promise<T> {
    const { credentials, gatewayId: directGatewayId, gatewayPoolId } = this.connection;
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;
    const key = {
      name: credentials.tsigKeyName,
      algorithm: credentials.tsigAlgorithm,
      secret: Buffer.from(credentials.tsigSecret, "base64")
    };

    if (gatewayPoolId && !gatewayRoutingService) {
      throw new RuleViolationError({
        message: "This DNS Server (RFC 2136) connection uses a Gateway pool, which is not supported on this operation"
      });
    }

    const gatewayId =
      gatewayPoolId && gatewayRoutingService
        ? await gatewayRoutingService.resolveEffectiveGatewayId({ gatewayId: directGatewayId, gatewayPoolId })
        : directGatewayId;

    if (!gatewayId) {
      // Dial the address that passed the private-IP check, so a second DNS lookup cannot point somewhere else.
      const [address] = await verifyHostInputValidity({
        host: credentials.host,
        isGateway: false,
        isDynamicSecret: false
      });
      const transport = createTcpTransport({ host: address, port: credentials.port, abortSignal });
      return operation(createDnsUpdateClient({ transport, key }));
    }

    if (!gatewayConnectionService) {
      throw new RuleViolationError({
        message: "This DNS Server (RFC 2136) connection uses a Gateway, which is not supported on this operation"
      });
    }

    const [targetHost] = await verifyHostInputValidity({
      host: credentials.host,
      isGateway: true,
      isDynamicSecret: false
    });
    const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost,
      targetPort: credentials.port
    });

    // Falling through to the direct path would bypass the gateway the connection is pinned to.
    if (!platformConnectionDetails) {
      throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
    }

    return gatewayConnectionService.withProxy(
      (proxyPort) => {
        const transport = createTcpTransport({ host: LOOPBACK_HOST, port: proxyPort, abortSignal });
        return operation(createDnsUpdateClient({ transport, key }));
      },
      { protocol: GatewayProxyProtocol.Tcp, ...platformConnectionDetails }
    );
  }

  async validateCredentials() {
    const { host, port } = this.connection.credentials;

    const toValidationError = (error: unknown) => {
      logger.warn(error, `DNS Server (RFC 2136) connection check failed [host=${host}] [port=${port}]`);
      return new RuleViolationError({
        message: `Unable to validate DNS Server (RFC 2136) connection to '${host}:${port}': ${rfc2136ErrorMessage(error, this.connection.credentials.tsigSecret)}`
      });
    };

    try {
      const result = await this.execute(async (client) => {
        // Mapped here: the Gateway proxy rethrows anything from inside as a BadRequestError carrying only the message
        try {
          return await client.checkKey();
        } catch (error) {
          throw toValidationError(error);
        }
      });
      if (result === "unverified") {
        logger.info(
          `DNS Server (RFC 2136) connection check: server reachable but did not sign its reply, key not verified [host=${host}] [port=${port}]`
        );
      }
    } catch (error) {
      if (isBadRequestError(error) || isNotFoundError(error) || error instanceof RuleViolationError) {
        throw error;
      }
      throw toValidationError(error);
    }

    return this.connection.credentials;
  }
}
