import { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import net, { isIP } from "node:net";
import { Duplex } from "node:stream";

import pg from "pg";

import { getTlsServerNameOptions } from "@app/lib/tls";
import { validateAndPinUrl } from "@app/lib/validator/safe-request";

import { TResolvedNativeTarget } from "../../../agent-vault-proxy/agent-vault-proxy-types";

const CANCEL_REQUEST_CODE = 80877102;
const CANCEL_TIMEOUT_MS = 5_000;
const APPLICATION_NAME = "infisical-agent-vault";

type TPgConnectionInternals = {
  stream: Duplex;
  attachListeners: (stream: EventEmitter) => void;
};

type TPgClientInternals = {
  connection: TPgConnectionInternals;
  processID: number | null;
  secretKey: number | null;
};

/**
 * pg's client, made safe against a server that doesn't follow the protocol. pg hands each message to the query that is
 * running, and throws a TypeError from the socket's data handler when none is (a row during startup, a second
 * CommandComplete) or when the query has no handler for it, and pg-protocol throws on a malformed message. Both happen
 * inside the socket's data event, which would be an uncaught exception. Here every message is parsed and handled
 * inside a guard that destroys the connection instead.
 */
export class GuardedPostgresClient extends pg.Client {
  constructor(config: pg.ClientConfig, onProtocolError: (error: unknown) => void) {
    super(config);
    const { connection } = this as unknown as TPgClientInternals;
    const attach = connection.attachListeners.bind(connection);
    connection.attachListeners = (stream: EventEmitter) => {
      const guarded = new EventEmitter();
      stream.on("data", (chunk: Buffer) => {
        try {
          guarded.emit("data", chunk);
        } catch (error) {
          onProtocolError(error);
        }
      });
      stream.on("end", () => guarded.emit("end"));
      attach(guarded);
    };
  }

  // The startup packet, exactly: no timeout parameters (PgBouncer refuses any it doesn't track) and nothing pg would
  // read from the pod's PG* environment.
  getStartupConf() {
    return {
      user: this.user ?? "",
      database: this.database ?? "",
      application_name: APPLICATION_NAME,
      client_encoding: "UTF8"
    };
  }

  get backendKey() {
    const { processID, secretKey } = this as unknown as TPgClientInternals;
    return processID === null || secretKey === null ? null : { processID, secretKey };
  }

  // The stream pg reads, which is the TLS socket once TLS is up.
  destroyStream() {
    (this as unknown as TPgClientInternals).connection.stream?.destroy();
  }
}

export type TPostgresAddress = {
  // What pg connects to: the address the host check passed, never a name that could resolve again.
  connectHost: string;
  // The configured host, for TLS's server name and certificate check.
  hostname: string;
};

/**
 * Resolves the service's host once, refuses private and reserved addresses and Infisical's own hosts, and returns the
 * address to connect to. Throws the checker's error for a refused or unresolvable host.
 */
export const checkPostgresHost = async (
  host: string,
  port: number,
  options: { resolve: (hostname: string) => Promise<LookupAddress[]>; reservedIpsMaxAgeMs: number }
): Promise<TPostgresAddress> => {
  const literal = isIP(host) === 6 ? `[${host}]` : host;
  const validated = await validateAndPinUrl(`postgres://${literal}:${port}`, options);
  // Development mode pins nothing, as for the gateway's HTTPS calls.
  if (!validated) return { connectHost: host, hostname: host };
  const entry = validated.entries.find((candidate) => candidate.family === 4) ?? validated.entries[0];
  return { connectHost: entry.address, hostname: validated.hostname };
};

// The service's TLS settings for pg. Off is plaintext to the database, as the service is configured; on checks the
// certificate against the configured host name, though pg connects to an address.
export const postgresSslConfig = (tls: TResolvedNativeTarget["tls"], hostname: string): pg.ClientConfig["ssl"] => {
  if (tls && !tls.enabled) return false;
  return {
    rejectUnauthorized: tls ? tls.verify : true,
    ...(tls?.ca ? { ca: tls.ca } : {}),
    ...getTlsServerNameOptions(hostname)
  };
};

// Postgres's CancelRequest on a connection of its own, to the address the query went to. Best effort and never awaited:
// the call has already ended by the time it is sent.
export const sendPostgresCancel = ({
  host,
  port,
  processID,
  secretKey
}: {
  host: string;
  port: number;
  processID: number;
  secretKey: number;
}) => {
  const packet = Buffer.alloc(16);
  packet.writeInt32BE(16, 0);
  packet.writeInt32BE(CANCEL_REQUEST_CODE, 4);
  packet.writeInt32BE(processID, 8);
  packet.writeInt32BE(secretKey, 12);
  const socket = net.connect({ host, port }, () => socket.end(packet));
  socket.setTimeout(CANCEL_TIMEOUT_MS, () => socket.destroy());
  socket.on("error", () => socket.destroy());
};
