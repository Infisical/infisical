import Redis from "ioredis";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { RedisConnectionMethod } from "../../models/providers/redis/redis-connection-enums";
import { TRedisConnectionConfig } from "../../models/providers/redis/redis-connection-types";

export const redisConnectionOption = () => {
  return {
    name: "Redis" as const,
    app: AppConnectionProvider.Redis as const,
    methods: Object.values(RedisConnectionMethod) as [RedisConnectionMethod.UsernameAndPassword],
    supportsPlatformManagement: false as const
  };
};

export class RedisClient {
  constructor(private readonly connection: Pick<TRedisConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials } = this.connection;
    const [hostIp] = await verifyHostInputValidity({ host: credentials.host, isDynamicSecret: false });

    let connection: Redis | null = null;
    try {
      connection = new Redis({
        username: credentials.username,
        host: hostIp,
        port: credentials.port,
        password: credentials.password,
        ...(credentials.sslEnabled && {
          tls: {
            rejectUnauthorized: credentials.sslRejectUnauthorized,
            ca: credentials.sslCertificate,
            ...getTlsServerNameOptions(credentials.host)
          }
        })
      });

      let result: string;
      if (credentials.password) {
        result = await connection.auth(credentials.username, credentials.password, () => {});
      } else {
        result = await connection.auth(credentials.username, () => {});
      }

      if (result !== "OK") {
        throw new RuleViolationError({ message: `Invalid credentials, Redis returned ${result} status` });
      }

      return credentials;
    } catch (err) {
      if (isBadRequestError(err)) {
        throw err;
      }
      throw new RuleViolationError({
        message: `Unable to validate connection: ${(err as Error)?.message || "verify credentials"}`
      });
    } finally {
      if (connection) await connection.quit();
    }
  }
}
