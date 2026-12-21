// Every number a PAM policy takes is whole, and the API refuses a fraction only once the template is saved.
export const policyNumberError = (value: unknown) =>
  typeof value === "number" && !Number.isInteger(value) ? "Use a whole number" : undefined;

export const hasPolicyNumberError = (policies: Record<string, unknown>) =>
  Object.values(policies).some((value) => policyNumberError(value) !== undefined);
