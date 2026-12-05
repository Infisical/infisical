import { RuleViolationError } from "@app/domains/lib/errors";

// node-saml parses with xml2js explicitArray and explicitCharkey: every child is an array, a text node is
// { _: "value" }, XML attributes sit under "$", and the root is either the Assertion or a Response wrapping one.
const samlXmlChildren = (node: unknown, name: string): unknown[] => {
  if (!node || typeof node !== "object") return [];
  const value = (node as Record<string, unknown>)[name];
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
};

const xmlAttribute = (node: unknown, name: string): string | undefined => {
  if (!node || typeof node !== "object") return undefined;
  const value = (node as { $?: Record<string, unknown> }).$?.[name];
  return typeof value === "string" ? value : undefined;
};

const getSamlAssertionNode = (parsedAssertion: unknown): unknown =>
  samlXmlChildren(parsedAssertion, "Assertion")[0] ??
  samlXmlChildren(samlXmlChildren(parsedAssertion, "Response")[0], "Assertion")[0] ??
  parsedAssertion;

const textOf = (node: unknown): string | undefined => {
  if (typeof node === "string") return node;
  if (node && typeof node === "object" && "_" in node && typeof (node as { _: unknown })._ === "string") {
    return (node as { _: string })._;
  }
  return undefined;
};

const parseTimestamp = (value: string | undefined) => {
  const timestamp = Date.parse(value ?? "");
  return Number.isFinite(timestamp) ? new Date(timestamp) : undefined;
};

// node-saml accepts no clock skew, so the margin only covers the gap between its check and the claim.
const SAML_ASSERTION_REPLAY_MARGIN_MS = 60 * 1000;
// node-saml accepts an assertion with no NotOnOrAfter indefinitely, which no replay record could cover. The SAML
// profile requires one, but some IdPs omit it, so instead of refusing those logins we accept such an assertion
// for this long after its IssueInstant and remember its ID for that same window.
export const SAML_ASSERTION_FALLBACK_WINDOW_MS = 60 * 60 * 1000;

export type TSamlAssertionReplayWindow =
  | { accepted: true; ttlSeconds: number }
  | { accepted: false; reason: "missing-timestamps" | "expired" };

// An assertion node-saml has already verified, as far as sign-in needs it: its ID and lifetime, to refuse a replay,
// and the authentication contexts the identity provider reports, for MFA trust.
export class SamlAssertion {
  private constructor(
    private readonly details: {
      assertionId?: string;
      issuedAt?: Date;
      expiresAt?: Date;
      authnContextClassRefs: string[];
    }
  ) {}

  static fromParsed(parsedAssertion: unknown): SamlAssertion {
    const assertion = getSamlAssertionNode(parsedAssertion);
    const expiries = [
      ...samlXmlChildren(assertion, "Conditions"),
      ...samlXmlChildren(assertion, "Subject")
        .flatMap((subject) => samlXmlChildren(subject, "SubjectConfirmation"))
        .flatMap((confirmation) => samlXmlChildren(confirmation, "SubjectConfirmationData"))
    ]
      .map((node) => parseTimestamp(xmlAttribute(node, "NotOnOrAfter"))?.getTime())
      .filter((timestamp): timestamp is number => timestamp !== undefined);

    return new SamlAssertion({
      assertionId: xmlAttribute(assertion, "ID")?.trim() || undefined,
      issuedAt: parseTimestamp(xmlAttribute(assertion, "IssueInstant")),
      // The latest NotOnOrAfter bounds how long node-saml would still accept the assertion.
      expiresAt: expiries.length ? new Date(Math.max(...expiries)) : undefined,
      authnContextClassRefs: samlXmlChildren(assertion, "AuthnStatement")
        .flatMap((statement) => samlXmlChildren(statement, "AuthnContext"))
        .flatMap((context) => samlXmlChildren(context, "AuthnContextClassRef"))
        .map(textOf)
        .filter((value): value is string => Boolean(value))
    });
  }

  get assertionId(): string | undefined {
    return this.details.assertionId;
  }

  get issuedAt(): Date | undefined {
    return this.details.issuedAt;
  }

  get expiresAt(): Date | undefined {
    return this.details.expiresAt;
  }

  get authnContextClassRefs(): string[] {
    return [...this.details.authnContextClassRefs];
  }

  // How long the assertion ID has to be remembered to refuse a replay: as long as node-saml would still accept it.
  replayWindow(now: number = Date.now()): TSamlAssertionReplayWindow {
    const { expiresAt, issuedAt } = this.details;
    let acceptedUntil: number;
    if (expiresAt) {
      acceptedUntil = expiresAt.getTime();
    } else if (issuedAt) {
      acceptedUntil = issuedAt.getTime() + SAML_ASSERTION_FALLBACK_WINDOW_MS;
    } else {
      return { accepted: false, reason: "missing-timestamps" };
    }

    const rememberUntil = acceptedUntil + SAML_ASSERTION_REPLAY_MARGIN_MS;
    if (rememberUntil <= now) return { accepted: false, reason: "expired" };

    return { accepted: true, ttlSeconds: Math.ceil((rememberUntil - now) / 1000) };
  }

  // What to claim in the replay cache, or why the assertion can't be made single-use.
  assertReplayable(now: number = Date.now()): { assertionId: string; ttlSeconds: number } {
    const { assertionId } = this.details;
    if (!assertionId) {
      throw new RuleViolationError({
        message:
          "The SAML response from your identity provider has no assertion ID, so Infisical cannot make sure it is used only once. Check the SAML app settings in your identity provider."
      });
    }
    const window = this.replayWindow(now);
    if (!window.accepted) {
      throw new RuleViolationError({
        message:
          window.reason === "expired"
            ? "This SAML response has expired. Sign in again through your identity provider."
            : "The SAML response from your identity provider has no expiry (NotOnOrAfter) or issue time (IssueInstant), so Infisical cannot make sure it is used only once. Check the SAML app settings in your identity provider."
      });
    }
    return { assertionId, ttlSeconds: window.ttlSeconds };
  }
}
