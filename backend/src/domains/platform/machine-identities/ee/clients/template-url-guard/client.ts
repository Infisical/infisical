import { RuleViolationError } from "@app/domains/lib/errors";
import { sanitizeUrlForLog } from "@app/lib/logger";
import { blockLocalAndPrivateIpAddresses } from "@app/lib/validator";

import { TTemplateUrlGuard } from "../../services/dependencies";

// The URL validator refuses with the HTTP layer's BadRequestError, which a domain cannot import, so it is told apart by
// name. Anything else it throws is a failed lookup or a URL that does not parse.
const isValidatorRefusal = (error: unknown) => error instanceof Error && error.name === "BadRequest";

export class TemplateUrlGuard implements TTemplateUrlGuard {
  // eslint-disable-next-line class-methods-use-this
  async assertAllowed(url: string): Promise<void> {
    await blockLocalAndPrivateIpAddresses(url);
  }

  // eslint-disable-next-line class-methods-use-this
  async assertResolvable(url: string, fieldLabel: string): Promise<void> {
    try {
      await blockLocalAndPrivateIpAddresses(url);
    } catch (error) {
      if (isValidatorRefusal(error)) throw error;
      throw new RuleViolationError({
        message: `Could not resolve the host of the ${fieldLabel} '${sanitizeUrlForLog(url)}'. Check the URL and that the host resolves from Infisical.`,
        cause: error
      });
    }
  }
}
