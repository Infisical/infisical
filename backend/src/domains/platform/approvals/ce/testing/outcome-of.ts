import { TActionOutcome, TApprovalType, TGrantOutcome } from "../services/dependencies";

// Narrow a real type's outcome, so a product's tests can call its hooks.
export const grantOutcomeOf = ({ type, outcome }: Pick<TApprovalType, "type" | "outcome">): TGrantOutcome => {
  if (outcome.kind !== "grant") throw new Error(`${type} does not issue grants`);
  return outcome;
};

export const actionOutcomeOf = ({ type, outcome }: Pick<TApprovalType, "type" | "outcome">): TActionOutcome => {
  if (outcome.kind !== "action") throw new Error(`${type} does not run an action`);
  return outcome;
};
