import { RuleViolationError } from "@app/domains/lib/errors";
import { sanitizeString } from "@app/lib/fn";

import { TSnowflakeConnection } from "../../models/providers/snowflake/snowflake-connection-types";

export const sanitizeSnowflakeError = (
  err: unknown,
  credentials: TSnowflakeConnection["credentials"],
  errorPrefix: string
) => {
  const sanitizedErrorMessage = sanitizeString({
    unsanitizedString: (err as Error)?.message ?? "",
    tokens: [credentials.password, credentials.username, credentials.account]
  });
  return new RuleViolationError({
    message: `${errorPrefix}: ${sanitizedErrorMessage || "verify credentials and permissions"}`
  });
};
