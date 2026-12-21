import RE2 from "re2";

export const AGENT_VAULT_VARIABLE_KEY_MAX_LENGTH = 64;
export const AGENT_VAULT_VARIABLE_VALUE_MAX_LENGTH = 8192;
export const AGENT_VAULT_MAX_VARIABLES = 500;
export const AGENT_VAULT_MAX_PERSONAL_VARIABLES = 100;
// Counts every {{...}}, a repeat included: repeating one short reference is what would let a field fill in to
// millions of characters. With the value limit this is the whole bound on a filled-in field, the text as typed
// plus three values, so no save reads another row to hold a field to it and none can race another past it.
export const AGENT_VAULT_MAX_REFERENCES_PER_FIELD = 3;

export const AGENT_VAULT_VARIABLE_KEY_RE = new RE2(/^[A-Z][A-Z0-9_]*$/);

export const AGENT_VAULT_VARIABLE_KEY_MESSAGE =
  "A variable key starts with a letter and uses only upper case letters, numbers and underscores, like GITHUB_TOKEN.";

// Never quotes the offending text: it was cut from a secret field, and a 400's message is logged.
export const AGENT_VAULT_MALFORMED_REFERENCE_MESSAGE = `Double braces are reserved for variable references, like {{GITHUB_TOKEN}}. ${AGENT_VAULT_VARIABLE_KEY_MESSAGE}`;

export const AGENT_VAULT_TOO_MANY_REFERENCES_MESSAGE = `A value can use at most ${AGENT_VAULT_MAX_REFERENCES_PER_FIELD} variable references, and a reference that repeats counts each time. Enter some of the values directly instead.`;

export const AGENT_VAULT_SSH_KEY_VARIABLE_MESSAGE =
  "An SSH key credential can't use variables yet, so its username, key and certificate can't contain double braces, as in {{SSH_USER}}. Enter the values themselves.";

export const AGENT_VAULT_INLINE_SERVICE_VARIABLE_MESSAGE =
  "Services sent with a session can't use variables, so a value can't wrap text in double braces, as in {{GITHUB_TOKEN}}. Send the value itself.";

export const AGENT_VAULT_MOVING_OFF_VARIABLES_URL =
  "https://infisical.com/docs/documentation/platform/agent-vault/moving-off-variables";

// A project that has no variable of a type can't start using that type: variables are being retired in favor of
// values entered on the service itself.
export const AGENT_VAULT_OAUTH_VARIABLES_RETIRED_MESSAGE = `Variables are being retired, so a project without OAuth variables can't add any. Give the service its own OAuth sign-in instead. See ${AGENT_VAULT_MOVING_OFF_VARIABLES_URL}#oauth-variables`;

export const AGENT_VAULT_VARIABLES_RETIRED_MESSAGE = `Variables are being retired, so a project without text variables can't add any. Enter the value directly in the service's credential or in your personal values instead. See ${AGENT_VAULT_MOVING_OFF_VARIABLES_URL}`;

// Every {{...}} counts as a reference, so a mistyped one fails the save instead of reaching a real host as
// literal text.
const REFERENCE_RE = new RE2(/\{\{([^{}]*)\}\}/g);
const STORED_REFERENCE_RE = new RE2(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const toVariableReference = (key: string) => `{{${key}}}`;

export const isVariableKey = (candidate: string) => AGENT_VAULT_VARIABLE_KEY_RE.test(candidate);

const findReferenceTokens = (text: string) => Array.from(text.matchAll(REFERENCE_RE), (match) => match[1]);

export const hasMalformedVariableReference = (text: string) =>
  findReferenceTokens(text).some((token) => !isVariableKey(token));

export const hasTooManyVariableReferences = (text: string) =>
  findReferenceTokens(text).length > AGENT_VAULT_MAX_REFERENCES_PER_FIELD;

// Well formed or not, anything that would count as a reference in a service that takes them.
export const hasVariableReference = (text: string) => findReferenceTokens(text).length > 0;

export const findVariableKeys = (text: string) => [
  ...new Set(findReferenceTokens(text).filter((token) => isVariableKey(token)))
];

/**
 * Sealed text names a variable by its id, not its key. The key form exists only at the API boundary, so a
 * rename touches one row, and resolve can never read a field and a key from either side of one.
 */
export const toStoredVariableReferences = (text: string, idOfKey: ReadonlyMap<string, string>) =>
  text.replace(REFERENCE_RE, (token: string, key: string) => {
    const id = idOfKey.get(key);
    return id ? toVariableReference(id) : token;
  });

// Only id-shaped tokens, so the lookup never hands Postgres a non-uuid and legacy literal braces never match.
export const findStoredVariableIds = (text: string) => [
  ...new Set(findReferenceTokens(text).filter((token) => STORED_REFERENCE_RE.test(token)))
];

/**
 * Anything that is not a known variable id stays as it was stored. A value saved before variables existed
 * can hold literal braces, and it has to keep reaching the host unchanged.
 */
export const expandStoredVariableReferences = (
  text: string,
  valueOfId: (variableId: string) => string | undefined
): string => {
  const valueOf = (inner: string) => (STORED_REFERENCE_RE.test(inner) ? valueOfId(inner) : undefined);
  return text.replace(REFERENCE_RE, (token: string, inner: string) => valueOf(inner) ?? token);
};
