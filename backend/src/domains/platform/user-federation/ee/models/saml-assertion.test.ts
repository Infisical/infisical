import { RuleViolationError } from "@app/domains/lib/errors";

import { SAML_ASSERTION_FALLBACK_WINDOW_MS, SamlAssertion } from "./saml-assertion";

const assertion = ({
  id = "_a1b2c3",
  issueInstant = "2026-10-31T10:00:00Z",
  conditionsNotOnOrAfter = "2026-10-31T10:05:00Z",
  subjectNotOnOrAfter = "2026-10-31T10:03:00Z"
}: {
  id?: string;
  issueInstant?: string;
  conditionsNotOnOrAfter?: string;
  subjectNotOnOrAfter?: string;
} = {}) => ({
  $: { ID: id, IssueInstant: issueInstant },
  Conditions: [{ $: { NotBefore: "2026-10-31T09:59:00Z", NotOnOrAfter: conditionsNotOnOrAfter } }],
  Subject: [
    {
      SubjectConfirmation: [
        {
          $: { Method: "urn:oasis:names:tc:SAML:2.0:cm:bearer" },
          SubjectConfirmationData: [{ $: { NotOnOrAfter: subjectNotOnOrAfter } }]
        }
      ]
    }
  ]
});

const now = Date.parse("2026-10-31T10:00:00Z");

describe("SamlAssertion", () => {
  describe("fromParsed", () => {
    test("should read the ID, IssueInstant and the latest NotOnOrAfter from an Assertion root", () => {
      // Action
      const parsed = SamlAssertion.fromParsed({ Assertion: assertion() });

      // Assert
      expect(parsed.assertionId).toBe("_a1b2c3");
      expect(parsed.issuedAt).toEqual(new Date("2026-10-31T10:00:00Z"));
      expect(parsed.expiresAt).toEqual(new Date("2026-10-31T10:05:00Z"));
    });

    test("should use the subject confirmation expiry when it is the later one", () => {
      // Action
      const parsed = SamlAssertion.fromParsed({
        Assertion: assertion({
          conditionsNotOnOrAfter: "2026-10-31T10:01:00Z",
          subjectNotOnOrAfter: "2026-10-31T10:09:00Z"
        })
      });

      // Assert
      expect(parsed.expiresAt).toEqual(new Date("2026-10-31T10:09:00Z"));
    });

    test("should find the assertion inside a Response wrapper", () => {
      // Action
      const parsed = SamlAssertion.fromParsed({ Response: [{ Assertion: [assertion()] }] });

      // Assert
      expect(parsed.assertionId).toBe("_a1b2c3");
    });

    test.each([
      ["no ID", { Assertion: { ...assertion(), $: { IssueInstant: "2026-10-31T10:00:00Z" } } }],
      ["a blank ID", { Assertion: assertion({ id: "  " }) }],
      ["nothing parsed", undefined]
    ])("should find no assertion ID for %s", (_case, parsedXml) => {
      // Action
      const parsed = SamlAssertion.fromParsed(parsedXml);

      // Assert
      expect(parsed.assertionId).toBeUndefined();
    });

    test.each([
      [
        "an assertion root",
        {
          Assertion: {
            $: { ID: "_abc" },
            AuthnStatement: [
              {
                $: { AuthnInstant: "2026-10-29T00:00:00Z" },
                AuthnContext: [
                  { AuthnContextClassRef: [{ _: "urn:oasis:names:tc:SAML:2.0:ac:classes:TimeSyncToken" }] }
                ]
              }
            ]
          }
        }
      ],
      [
        "a response wrapper",
        {
          Response: {
            Assertion: [
              {
                AuthnStatement: [
                  { AuthnContext: [{ AuthnContextClassRef: ["urn:oasis:names:tc:SAML:2.0:ac:classes:TimeSyncToken"] }] }
                ]
              }
            ]
          }
        }
      ]
    ])("should read the authentication contexts from %s", (_case, parsedXml) => {
      // Action
      const parsed = SamlAssertion.fromParsed(parsedXml);

      // Assert
      expect(parsed.authnContextClassRefs).toEqual(["urn:oasis:names:tc:SAML:2.0:ac:classes:TimeSyncToken"]);
    });

    test("should read no authentication contexts from an assertion without an authentication statement", () => {
      // Action
      const parsed = [SamlAssertion.fromParsed({ Assertion: { Subject: [{}] } }), SamlAssertion.fromParsed(undefined)];

      // Assert
      expect(parsed.map((assertionOf) => assertionOf.authnContextClassRefs)).toEqual([[], []]);
    });

    test("should read no timestamps when none is present or parseable", () => {
      // Action
      const parsed = SamlAssertion.fromParsed({
        Assertion: {
          $: { ID: "_x", IssueInstant: "yesterday" },
          Conditions: [{ $: { NotOnOrAfter: "not a date" } }],
          Subject: [{}]
        }
      });

      // Assert
      expect(parsed.assertionId).toBe("_x");
      expect(parsed.issuedAt).toBeUndefined();
      expect(parsed.expiresAt).toBeUndefined();
    });
  });

  describe("replayWindow", () => {
    test("should remember the ID until NotOnOrAfter plus the margin, preferring it over IssueInstant", () => {
      // Setup
      const parsed = SamlAssertion.fromParsed({ Assertion: assertion({ issueInstant: "2026-10-31T09:59:00Z" }) });

      // Action
      const window = parsed.replayWindow(now);

      // Assert
      expect(window).toEqual({ accepted: true, ttlSeconds: 360 });
    });

    test("should fall back to a fixed window after IssueInstant when NotOnOrAfter is missing", () => {
      // Setup
      const parsed = SamlAssertion.fromParsed({
        Assertion: { $: { ID: "_x", IssueInstant: new Date(now - 10 * 60 * 1000).toISOString() } }
      });

      // Action
      const window = parsed.replayWindow(now);

      // Assert
      expect(window).toEqual({
        accepted: true,
        ttlSeconds: (SAML_ASSERTION_FALLBACK_WINDOW_MS - 10 * 60 * 1000) / 1000 + 60
      });
    });

    test("should cover an IssueInstant in the future until the whole window has passed", () => {
      // Setup
      const issuedAt = new Date(now + 5 * 60 * 1000).toISOString();
      const parsed = SamlAssertion.fromParsed({ Assertion: { $: { ID: "_x", IssueInstant: issuedAt } } });

      // Action
      const window = parsed.replayWindow(now);

      // Assert
      expect(window).toEqual({
        accepted: true,
        ttlSeconds: (SAML_ASSERTION_FALLBACK_WINDOW_MS + 5 * 60 * 1000) / 1000 + 60
      });
    });

    test("should refuse an assertion with neither NotOnOrAfter nor IssueInstant", () => {
      // Setup
      const parsed = SamlAssertion.fromParsed({ Assertion: { $: { ID: "_x" } } });

      // Action
      const window = parsed.replayWindow(now);

      // Assert
      expect(window).toEqual({ accepted: false, reason: "missing-timestamps" });
    });

    test("should refuse an assertion without NotOnOrAfter issued before the fallback window", () => {
      // Setup
      const issuedAt = new Date(now - SAML_ASSERTION_FALLBACK_WINDOW_MS - 2 * 60 * 1000).toISOString();
      const parsed = SamlAssertion.fromParsed({ Assertion: { $: { ID: "_x", IssueInstant: issuedAt } } });

      // Action
      const window = parsed.replayWindow(now);

      // Assert
      expect(window).toEqual({ accepted: false, reason: "expired" });
    });
  });

  describe("assertReplayable", () => {
    test("should give the ID and how long to remember it", () => {
      // Setup
      const parsed = SamlAssertion.fromParsed({ Assertion: assertion() });

      // Action
      const replayable = parsed.assertReplayable(now);

      // Assert
      expect(replayable).toEqual({ assertionId: "_a1b2c3", ttlSeconds: 360 });
    });

    test.each([
      [
        "no assertion ID",
        { Assertion: assertion({ id: "" }) },
        "The SAML response from your identity provider has no assertion ID"
      ],
      [
        "no timestamps",
        { Assertion: { $: { ID: "_x", IssueInstant: "yesterday" }, Conditions: [{ $: { NotOnOrAfter: "never" } }] } },
        "has no expiry (NotOnOrAfter) or issue time (IssueInstant)"
      ],
      [
        "an expired assertion",
        {
          Assertion: assertion({
            conditionsNotOnOrAfter: "2026-10-31T09:00:00Z",
            subjectNotOnOrAfter: "2026-10-31T09:00:00Z"
          })
        },
        "This SAML response has expired. Sign in again through your identity provider."
      ]
    ])("should refuse %s", (_case, parsedXml, message) => {
      // Setup
      const parsed = SamlAssertion.fromParsed(parsedXml);

      // Action
      const check = () => parsed.assertReplayable(now);

      // Assert
      expect(check).toThrow(RuleViolationError);
      expect(check).toThrow(message);
    });
  });
});
