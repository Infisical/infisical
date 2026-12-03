import { RuleViolationError } from "@app/domains/lib/errors";
import { blockLocalAndPrivateIpAddresses } from "@app/lib/validator";

// @app/lib/validator refuses a URL with the HTTP layer's BadRequestError, which a domain cannot import. It is the
// only error those checks raise on purpose; a lookup that fails is the resolver's own error.
export const isRefusedRequest = (error: unknown): error is Error =>
  error instanceof RuleViolationError || (error instanceof Error && error.name === "BadRequest");

// The save-time check on a URL an admin enters, refused with the validator's own message.
export const assertUrlAllowed = async (url: string): Promise<void> => {
  try {
    await blockLocalAndPrivateIpAddresses(url);
  } catch (error) {
    if (isRefusedRequest(error) && !(error instanceof RuleViolationError)) {
      throw new RuleViolationError({ message: error.message, cause: error });
    }
    throw error;
  }
};
