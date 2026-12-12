import picomatch from "picomatch";

export const doesFieldValueMatchJwtPolicy = (fieldValue: string | boolean | number, policyValue: string) => {
  if (typeof fieldValue === "boolean") {
    return fieldValue === (policyValue === "true");
  }

  if (typeof fieldValue === "number") {
    return fieldValue === parseInt(policyValue, 10);
  }

  return policyValue === fieldValue || picomatch.isMatch(fieldValue, policyValue, { bash: true });
};

// RFC 7519 section 4.1.3 lets "aud" be a string or an array of strings.
export const doesAudValueMatchJwtPolicy = (fieldValue: string | number | boolean | string[], policyValue: string) => {
  if (Array.isArray(fieldValue)) {
    return fieldValue.some((entry) => doesFieldValueMatchJwtPolicy(entry, policyValue));
  }

  return doesFieldValueMatchJwtPolicy(fieldValue, policyValue);
};
