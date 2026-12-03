import { RuleViolationError } from "@app/domains/lib/errors";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

// The lib check refuses with the HTTP layer's BadRequestError (name "BadRequest"); the message is kept. A DNS failure it
// does not catch keeps its own error.
export const assertRelayHostValid = async (host: string): Promise<void> => {
  try {
    await verifyHostInputValidity({ host, isDynamicSecret: false });
  } catch (error) {
    if (error instanceof Error && error.name === "BadRequest") {
      throw new RuleViolationError({ message: error.message, cause: error });
    }
    throw error;
  }
};
