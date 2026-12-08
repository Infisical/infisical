import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import {
  CaOrderOutcomeUnknownError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";

import { isTerminalIssuanceError } from "./signer-issuance-errors";

describe("isTerminalIssuanceError", () => {
  test("KMS Core rule violations and missing entities are terminal", () => {
    expect(isTerminalIssuanceError(new RuleViolationError({ message: "Key is disabled" }))).toBe(true);
    expect(isTerminalIssuanceError(new EntityNotFoundError({ message: "Key not found" }))).toBe(true);
  });

  test("state conflicts stay retryable", () => {
    expect(isTerminalIssuanceError(new StateConflictError({ message: "Key is being rotated" }))).toBe(false);
  });

  test("a temporary CA error stays retryable, since the CA never took the order", () => {
    expect(isTerminalIssuanceError(new RetryableCaError("AWS Private CA is temporarily unavailable"))).toBe(false);
  });

  test("an order the CA may have taken is terminal, so the signer never orders twice", () => {
    expect(isTerminalIssuanceError(new CaOrderOutcomeUnknownError("may have been issued"))).toBe(true);
  });
});
