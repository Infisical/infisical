import { RuleViolationError } from "@app/domains/lib/errors";
import { parseDirectAddress } from "@app/lib/gateway-v2/gateway-transport-fns";
import { assertHostNotInfisicalInfrastructure, verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { THostValidationClient } from "../../services/dependencies";

// The lib helpers refuse with the HTTP layer's BadRequestError, whose default name is "BadRequest". A DNS failure they
// do not catch keeps its own error.
const isValidatorRefusal = (error: unknown): error is Error => error instanceof Error && error.name === "BadRequest";

const asRuleViolation = (error: unknown) =>
  isValidatorRefusal(error) ? new RuleViolationError({ message: error.message, cause: error }) : error;

export class HostValidationClient implements THostValidationClient {
  // eslint-disable-next-line class-methods-use-this
  async assertDirectAddressDialable(directAddress: string): Promise<void> {
    let host: string;
    try {
      ({ host } = parseDirectAddress(directAddress));
    } catch (error) {
      throw asRuleViolation(error);
    }
    try {
      await assertHostNotInfisicalInfrastructure({ host });
    } catch (error) {
      throw asRuleViolation(error);
    }
  }

  // eslint-disable-next-line class-methods-use-this
  async assertRelayHostValid(host: string): Promise<void> {
    try {
      await verifyHostInputValidity({ host, isDynamicSecret: false });
    } catch (error) {
      throw asRuleViolation(error);
    }
  }
}
