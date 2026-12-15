import { MongoClient } from "mongodb";
import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { MongoDBConnectionMethod } from "../../models/providers/mongodb/mongodb-connection-enums";

export const mongoDBConnectionOption = () => {
  return {
    name: "MongoDB" as const,
    app: AppConnectionProvider.MongoDB as const,
    methods: Object.values(MongoDBConnectionMethod) as [MongoDBConnectionMethod.UsernameAndPassword],
    supportsPlatformManagement: false as const
  };
};

export type TMongoDBConnectionCredentials = {
  host: string;
  port?: number;
  database: string;
  username: string;
  password: string;
  tlsEnabled?: boolean;
  tlsRejectUnauthorized?: boolean;
  tlsCertificate?: string;
};

export type TCreateMongoClientOptions = {
  authCredentials?: { username: string; password: string };
  validateConnection?: boolean;
};

const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;

/** Opens MongoDB clients on one connection's server. */
export class MongoDBClient {
  constructor(private readonly connection: { credentials: TMongoDBConnectionCredentials }) {}

  /** The caller closes the client. */
  async connect(options?: TCreateMongoClientOptions): Promise<MongoClient> {
    const { credentials } = this.connection;
    const srvRegex = new RE2("^mongodb\\+srv:\\/\\/");
    const protocolRegex = new RE2("^mongodb:\\/\\/");

    let normalizedHost = credentials.host.trim();
    const isSrvFromHost = srvRegex.test(normalizedHost);
    if (isSrvFromHost) {
      normalizedHost = srvRegex.replace(normalizedHost, "");
    } else if (protocolRegex.test(normalizedHost)) {
      normalizedHost = protocolRegex.replace(normalizedHost, "");
    }

    const [hostIp] = await verifyHostInputValidity({ host: normalizedHost, isDynamicSecret: false });

    const isSrv = !credentials.port || isSrvFromHost;
    const uri = isSrv ? `mongodb+srv://${hostIp}` : `mongodb://${hostIp}:${credentials.port}`;

    const authCredentials = options?.authCredentials ?? {
      username: credentials.username,
      password: credentials.password
    };

    const clientOptions: {
      auth?: { username: string; password?: string };
      authSource?: string;
      tls?: boolean;
      tlsInsecure?: boolean;
      ca?: string;
      directConnection?: boolean;
      connectTimeoutMS?: number;
      serverSelectionTimeoutMS?: number;
      socketTimeoutMS?: number;
    } = {
      auth: {
        username: authCredentials.username,
        password: authCredentials.password
      },
      authSource: isSrv ? undefined : credentials.database,
      directConnection: !isSrv,
      connectTimeoutMS: DEFAULT_CONNECTION_TIMEOUT_MS,
      serverSelectionTimeoutMS: DEFAULT_CONNECTION_TIMEOUT_MS,
      socketTimeoutMS: DEFAULT_CONNECTION_TIMEOUT_MS
    };

    if (credentials.tlsEnabled) {
      clientOptions.tls = true;
      clientOptions.tlsInsecure = !credentials.tlsRejectUnauthorized;
      if (credentials.tlsCertificate) {
        clientOptions.ca = credentials.tlsCertificate;
      }
    }

    const client = new MongoClient(uri, clientOptions);

    if (options?.validateConnection) {
      await client
        .db(credentials.database)
        .command({ ping: 1 })
        .then(() => true);
    }

    return client;
  }

  async validateCredentials() {
    let client: MongoClient | null = null;
    try {
      client = await this.connect({ validateConnection: true });

      if (client) await client.close();

      return this.connection.credentials;
    } catch (err) {
      if (isBadRequestError(err)) {
        throw err;
      }
      throw new RuleViolationError({
        message: `Unable to validate connection: ${(err as Error)?.message || "verify credentials"}`
      });
    } finally {
      if (client) await client.close();
    }
  }
}
