import net from "node:net";

import { withGatewayV2Proxy } from "@app/lib/gateway-v2/gateway-v2";
import { GatewayProxyProtocol, TGatewayV2ConnectionDetails } from "@app/lib/gateway-v2/types";

import { TGatewayProbeClient } from "../../services/helpers/gateway-network-types";

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_RESPONSE_BYTES = 1024;

// Old gateways answer "PONG", new ones a line of JSON.
const isCompleteReply = (reply: string) => reply === "PONG" || reply.includes("\n") || reply.endsWith("}");

export class GatewayProbeClient implements TGatewayProbeClient {
  // eslint-disable-next-line class-methods-use-this
  async probe(connectionDetails: TGatewayV2ConnectionDetails): Promise<string> {
    return withGatewayV2Proxy(
      (port) =>
        new Promise<string>((resolve, reject) => {
          const socket = new net.Socket();
          let isResolved = false;
          const chunks: Buffer[] = [];

          socket.setTimeout(PROBE_TIMEOUT_MS);

          const cleanup = () => {
            if (!socket.destroyed) socket.destroy();
          };

          const settle = (outcome: () => void) => {
            if (isResolved) return;
            isResolved = true;
            cleanup();
            outcome();
          };

          socket.on("data", (data: Buffer) => {
            chunks.push(data);
            const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
            if (totalLength > PROBE_MAX_RESPONSE_BYTES) {
              settle(() => reject(new Error("Probe response exceeded 1KB limit")));
              return;
            }
            const reply = Buffer.concat(chunks).toString().trim();
            if (isCompleteReply(reply)) settle(() => resolve(reply));
          });

          socket.on("error", (err: Error) => settle(() => reject(new Error(`TCP connection error: ${err.message}`))));
          socket.on("timeout", () => settle(() => reject(new Error("TCP connection timeout"))));
          socket.on("close", () => settle(() => reject(new Error("Connection closed without receiving response"))));

          socket.connect(port, "localhost");
        }),
      { protocol: GatewayProxyProtocol.Health, ...connectionDetails }
    );
  }
}
