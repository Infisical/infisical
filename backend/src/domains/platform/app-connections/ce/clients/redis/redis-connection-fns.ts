import Redis from "ioredis";

import { RuleViolationError } from "@app/domains/lib/errors";
import { verifyHostInputValidity } from "@app/ee/services/dynamic-secret/dynamic-secret-fns";
import { isBadRequestError } from "@app/lib/errors/guards";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { RedisConnectionMethod } from "../../models/providers/redis/redis-connection-enums";
import { TRedisConnectionConfig } from "../../models/providers/redis/redis-connection-types";

export const getRedisConnectionListItem = () => {
  return {
    name: "Redis" as const,
    app: AppConnectionProvider.Redis as const,
    methods: Object.values(RedisConnectionMethod) as [RedisConnectionMethod.UsernameAndPassword],
    supportsPlatformManagement: false as const
  };
};

export const validateRedisConnectionCredentials = async (config: TRedisConnectionConfig) => {
  const [hostIp] = await verifyHostInputValidity({ host: config.credentials.host, isDynamicSecret: false });

  let connection: Redis | null = null;
  try {
    connection = new Redis({
      username: config.credentials.username,
      host: hostIp,
      port: config.credentials.port,
      password: config.credentials.password,
      ...(config.credentials.sslEnabled && {
        tls: {
          rejectUnauthorized: config.credentials.sslRejectUnauthorized,
          ca: config.credentials.sslCertificate
        }
      })
    });

    let result: string;
    if (config.credentials.password) {
      result = await connection.auth(config.credentials.username, config.credentials.password, () => {});
    } else {
      result = await connection.auth(config.credentials.username, () => {});
    }

    if (result !== "OK") {
      throw new RuleViolationError({ message: `Invalid credentials, Redis returned ${result} status` });
    }

    return config.credentials;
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
};
