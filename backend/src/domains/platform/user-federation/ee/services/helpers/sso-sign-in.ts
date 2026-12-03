import { RuleViolationError } from "@app/domains/lib/errors";

import { TVerifiedEmailDomains } from "../dependencies";

// SSO sign-in admits only addresses on a domain the org verified, so an identity provider can't sign a user into an
// org by asserting an address the org does not own.
export const assertEmailDomainOwned = async (
  verifiedEmailDomains: Pick<TVerifiedEmailDomains, "isEmailDomainOwnedBy">,
  { email, orgId }: { email: string; orgId: string }
): Promise<void> => {
  if (!email.split("@")?.[1]) throw new RuleViolationError({ message: "Invalid email address" });
  if (!(await verifiedEmailDomains.isEmailDomainOwnedBy({ email, orgId }))) {
    throw new RuleViolationError({
      message:
        "The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance."
    });
  }
};
