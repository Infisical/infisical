import picomatch from "picomatch";

export const doesFieldValueMatchJwtPolicy = (
  fieldValue: string | boolean | number | string[],
  policyValue: string
) => {
  if (Array.isArray(fieldValue)) {
    return fieldValue.some((value) => doesFieldValueMatchJwtPolicy(value, policyValue));
  }

  if (typeof fieldValue === "boolean") {
    return fieldValue === (policyValue === "true");
  }

  if (typeof fieldValue === "number") {
    return fieldValue === parseInt(policyValue, 10);
  }

  return policyValue === fieldValue || picomatch.isMatch(fieldValue, policyValue, { bash: true });
};
