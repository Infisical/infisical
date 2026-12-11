// "amr" is the OIDC Core claim name. SAML has no standard attribute name, so the Okta convention is the default.
const DEFAULT_MFA_CLAIM_NAME = "amr";

// Entra ID reports a push or TOTP login as Password in AuthnContextClassRef and puts multipleauthn only in this
// attribute, which it sends without configuration, so it is the default for Entra configs.
const SAML_PROVIDER_MFA_SIGNAL_ATTRIBUTES: Record<string, string> = {
  "azure-saml": "http://schemas.microsoft.com/claims/authnmethodsreferences"
};

// RFC 8176 value for a completed multi-factor login; Okta, Entra ID, Auth0, Google and Duo all emit it.
const DEFAULT_OIDC_MFA_CLAIM_VALUES = ["mfa"];

// Only classes whose definition asserts two factors: SmartcardPKI's schema requires a card plus an
// ActivationPin, alongside MobileTwoFactorContract, the REFEDS MFA profile and Entra ID's satisfied-MFA class.
// Possession-only classes such as Smartcard, SoftwarePKI and TimeSyncToken (its schema requires only the token),
// and single-factor ones such as PasswordProtectedTransport and MobileTwoFactorUnregistered, are deliberately
// absent; an org that knows its IdP only issues them after MFA adds them to `mfaAuthnContexts`.
const DEFAULT_SAML_MFA_AUTHN_CONTEXTS = [
  "urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorContract",
  "urn:oasis:names:tc:SAML:2.0:ac:classes:SmartcardPKI",
  "https://refeds.org/profile/mfa",
  "http://schemas.microsoft.com/claims/multipleauthn"
];

// The RFC 8176 value, plus the URI Entra ID uses in its authnmethodsreferences claim. Possession values such as
// Okta's swk (a passkey) are absent because a passkey can also be the only factor; an org whose IdP only issues
// them after another factor adds them to `mfaAttributeValues`.
const DEFAULT_SAML_MFA_ATTRIBUTE_VALUES = ["mfa", "http://schemas.microsoft.com/claims/multipleauthn"];

// The assertion is signed, but a misbehaving IdP could still send an absurd number of values.
const MAX_SIGNAL_VALUES = 50;
const MAX_SIGNAL_VALUE_LENGTH = 512;

type TSamlMfaSignalConfig = {
  authProvider?: string | null;
  mfaSignalAttribute?: string | null;
  mfaAuthnContexts?: string[] | null;
  mfaAttributeValues?: string[] | null;
};

type TOidcMfaSignalConfig = {
  mfaClaimName?: string | null;
  mfaAmrValues?: string[] | null;
};

const toStringList = (value: unknown): string[] => {
  const raw = Array.isArray(value) ? value : [value];
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= MAX_SIGNAL_VALUE_LENGTH)
    .slice(0, MAX_SIGNAL_VALUES);
};

const matchingValues = (values: string[], accepted: string[]) => {
  const acceptedSet = new Set(accepted.map((item) => item.trim().toLowerCase()));
  return values.filter((value) => acceptedSet.has(value.toLowerCase()));
};

const findKey = (record: Record<string, unknown>, name: string) => {
  const wanted = name.trim().toLowerCase();
  return Object.keys(record).find((key) => key.toLowerCase() === wanted);
};

// Whether an identity provider said a login passed multi-factor authentication. `evidence` is what matched the
// accepted values and decided `verified`; `received` is everything the IdP sent in the fields that were read, so an
// admin can see why a login was not trusted and which value to accept.
export class IdpMfaSignal {
  private constructor(
    readonly verified: boolean,
    readonly evidence: string[],
    readonly received: string[]
  ) {}

  static fromOidc({
    claims,
    config
  }: {
    claims: Record<string, unknown>;
    config?: TOidcMfaSignalConfig | null;
  }): IdpMfaSignal {
    const claimName = config?.mfaClaimName?.trim() || DEFAULT_MFA_CLAIM_NAME;
    const claimKey = findKey(claims, claimName);
    const accepted = [...DEFAULT_OIDC_MFA_CLAIM_VALUES, ...(config?.mfaAmrValues ?? [])];
    const received = claimKey ? toStringList(claims[claimKey]) : [];
    const evidence = matchingValues(received, accepted);
    return new IdpMfaSignal(evidence.length > 0, evidence, received);
  }

  static fromSaml({
    authnContextClassRefs,
    attributes: assertedAttributes,
    config
  }: {
    authnContextClassRefs: string[];
    attributes?: Record<string, unknown> | null;
    config?: TSamlMfaSignalConfig | null;
  }): IdpMfaSignal {
    const acceptedContexts = [...DEFAULT_SAML_MFA_AUTHN_CONTEXTS, ...(config?.mfaAuthnContexts ?? [])];
    const receivedContexts = toStringList(authnContextClassRefs);
    const evidence = matchingValues(receivedContexts, acceptedContexts);

    const attributes = assertedAttributes ?? {};
    const attributeName =
      config?.mfaSignalAttribute?.trim() ||
      SAML_PROVIDER_MFA_SIGNAL_ATTRIBUTES[config?.authProvider ?? ""] ||
      DEFAULT_MFA_CLAIM_NAME;
    const attributeKey = findKey(attributes, attributeName);
    const receivedAttributeValues = attributeKey ? toStringList(attributes[attributeKey]) : [];
    const acceptedAttributeValues = [...DEFAULT_SAML_MFA_ATTRIBUTE_VALUES, ...(config?.mfaAttributeValues ?? [])];
    matchingValues(receivedAttributeValues, acceptedAttributeValues).forEach((value) => {
      evidence.push(`${attributeKey}=${value}`);
    });

    const received = [...receivedContexts, ...receivedAttributeValues.map((value) => `${attributeKey}=${value}`)].slice(
      0,
      MAX_SIGNAL_VALUES
    );

    return new IdpMfaSignal(evidence.length > 0, evidence, received);
  }
}
