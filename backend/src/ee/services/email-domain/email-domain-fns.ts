import { TEmailDomains } from "@app/db/schemas";
import { BadRequestError } from "@app/lib/errors";

import { TEmailDomainDALFactory } from "./email-domain-dal";
import { EmailDomainStatus, SsoEmailDomainError } from "./email-domain-types";

// SSO login only admits users from the org's verified domains, so a config created without one can never sign anyone in.
export const assertOrgHasVerifiedEmailDomain = async ({
  orgId,
  emailDomainDAL
}: {
  orgId: string;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "findOne">;
}) => {
  const verifiedDomain = await emailDomainDAL.findOne({ orgId, status: EmailDomainStatus.Verified });
  if (!verifiedDomain) {
    throw new BadRequestError({
      name: SsoEmailDomainError.NotVerified,
      message: "Verify an email domain for this organization before adding an SSO configuration."
    });
  }
};

/**
 * Given an email and orgId, verifies the org is allowed to manage a user with this email and
 * returns the verified domain record.
 */
export const verifyEmailDomainOwnership = async ({
  email,
  orgId,
  emailDomainDAL
}: {
  email: string;
  orgId: string;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "findOne">;
}): Promise<TEmailDomains> => {
  const emailDomain = email.split("@")?.[1];
  if (!emailDomain) throw new BadRequestError({ message: "Invalid email address" });

  const verifiedDomain = await emailDomainDAL.findOne({
    domain: emailDomain.toLowerCase().trim(),
    status: EmailDomainStatus.Verified,
    orgId
  });

  if (!verifiedDomain) {
    throw new BadRequestError({
      message:
        "The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance."
    });
  }

  return verifiedDomain;
};
