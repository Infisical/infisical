import { SearchResourceOperators, TSearchResourceOperator } from "./search";

// The in-memory twin of buildKnexQuery in ./db.ts, for rows a query already loaded. Matches as Postgres does: a null
// column matches no operator, several columns match when any does, and every operator of one condition must hold.
// $contains is ILIKE: a case-insensitive substring, with % and _ taken literally.
export const matchesSearchCondition = (values: (string | null)[], condition: TSearchResourceOperator): boolean => {
  if (typeof condition === "string" || typeof condition === "number") {
    return values.some((value) => value !== null && value === String(condition));
  }
  return (Object.keys(condition) as SearchResourceOperators[]).every((operator) => {
    const operand = condition[operator];
    if (operand === undefined) return true;
    switch (operator) {
      case SearchResourceOperators.$eq:
        return values.some((value) => value !== null && value === String(operand));
      case SearchResourceOperators.$neq:
        return values.some((value) => value !== null && value !== String(operand));
      case SearchResourceOperators.$in: {
        if (!Array.isArray(operand)) throw new Error("Invalid value type for $in operator");
        const wanted = new Set(operand.map(String));
        return values.some((value) => value !== null && wanted.has(value));
      }
      case SearchResourceOperators.$contains: {
        if (typeof operand !== "string") throw new Error("Invalid value type for $contains operator");
        const needle = operand.toLowerCase();
        return values.some((value) => value !== null && value.toLowerCase().includes(needle));
      }
      default:
        throw new Error(`Unsupported operator: ${String(operator)}`);
    }
  });
};
