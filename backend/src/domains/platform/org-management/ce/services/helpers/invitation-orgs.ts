import { EntityNotFoundError } from "@app/domains/lib/errors";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Organization, TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

import { TOrgSsoEnforcement, TOrgSsoSettings } from "../dependencies";

export const findInvitationOrg = async (
  organizationsService: TOrganizationsService,
  orgSsoSettings: TOrgSsoSettings,
  orgId: string
): Promise<{ org: Organization; sso: TOrgSsoEnforcement }> => {
  const [org, sso] = await Promise.all([
    organizationsService.findAnyOrganization(orgId),
    orgSsoSettings.findSettings(orgId)
  ]);
  if (!org || !sso) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
  return { org, sso };
};

export const isEmailLoginEnabled = async (instanceConfigService: TInstanceConfigService): Promise<boolean> =>
  (await instanceConfigService.getLoginPolicy()).allows(LoginMethod.EMAIL);
