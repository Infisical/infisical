import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { TSubjectTokenVerifier } from "../services/dependencies";

type TVerification = { orgId: string; subjectToken: string; expectedAudience: string };

// Accepts the tokens a test registered, for the org and audience it registered them with. `blockers` and `failure` stand
// in for an org that cannot verify anything and an identity provider that cannot be reached.
export class FakeSubjectTokenVerifier implements TSubjectTokenVerifier {
  readonly blockers = new Map<string, string>();

  readonly verifications: TVerification[] = [];

  failure: Error | null = null;

  private readonly tokens = new Map<string, { orgId: string; audience: string; subject: string }>();

  accept(subjectToken: string, token: { orgId: string; audience: string; subject: string }): this {
    this.tokens.set(subjectToken, token);
    return this;
  }

  async findSubjectTokenVerificationBlocker(orgId: string): Promise<string | null> {
    return this.blockers.get(orgId) ?? null;
  }

  async verifySubjectToken(input: TVerification): Promise<{ subject: string; issuer: string }> {
    this.verifications.push(input);
    if (this.failure) throw this.failure;

    const token = this.tokens.get(input.subjectToken);
    if (!token || token.orgId !== input.orgId || token.audience !== input.expectedAudience) {
      throw new AuthenticationRefusedError({ message: "The subject token could not be verified." });
    }
    return { subject: token.subject, issuer: "https://idp.example.com" };
  }
}
