import RE2 from "re2";

import { CLASSIFICATION_RULES } from "./classification-rules";
import { TSecretClassificationRule } from "./secret-classification-types";

// Fits a 4096-bit PEM private key and a GCP service account JSON holding one (about 3,900 characters).
const MAX_VALUE_LENGTH = 5000;
const TEST_KEY_PREFIXES = ["sk_test_", "rk_test_"];

let compiledRules: (Omit<TSecretClassificationRule, "regex"> & { pattern: RE2 })[] | undefined;

const getRules = () => {
  compiledRules ??= CLASSIFICATION_RULES.map(({ regex, ...rule }) => ({
    ...rule,
    pattern: new RE2(regex)
  }));
  return compiledRules;
};

const shannonEntropy = (text: string) => {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  counts.forEach((count) => {
    entropy -= (count / text.length) * Math.log2(count / text.length);
  });
  return entropy;
};

/**
 * Names the kind of credential a value is (`stripe-access-token`, `postgres-connection-string`), or returns null.
 * It reads the value alone, never a name, and matches only when the whole value is the credential: a config file
 * that contains a key is not one.
 */
export const classifySecretValue = (rawValue: string): string | null => {
  const value = rawValue.trim();
  if (!value || value.length > MAX_VALUE_LENGTH) return null;
  if (TEST_KEY_PREFIXES.some((prefix) => value.startsWith(prefix))) return null;

  const lowerCaseValue = value.toLowerCase();
  for (const rule of getRules()) {
    if (rule.keywords.some((keyword) => lowerCaseValue.includes(keyword))) {
      const match = rule.pattern.exec(value);
      if (
        match?.[0] === value &&
        (rule.entropy === undefined || shannonEntropy(match[rule.secretGroup ?? 1] ?? value) > rule.entropy)
      ) {
        return rule.id;
      }
    }
  }
  return null;
};
