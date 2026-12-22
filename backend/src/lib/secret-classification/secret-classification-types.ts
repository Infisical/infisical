export type TSecretClassificationRule = {
  id: string;
  // Go RE2 syntax, as betterleaks writes it.
  regex: string;
  // Lowercase substrings. A value is tested against the regex only if it contains one of them.
  keywords: string[];
  // The capture group holding the credential, when it is not the first.
  secretGroup?: number;
  entropy?: number;
};
