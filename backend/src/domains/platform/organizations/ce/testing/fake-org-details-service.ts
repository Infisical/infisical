/* eslint-disable class-methods-use-this */
import { TOrganizationWithSubOrgs } from "../services/dependencies";
import { TOrgDetailsService } from "../services/org-details/service";

export class FakeOrgDetailsService implements TOrgDetailsService {
  readonly userOrgTrees = new Map<string, TOrganizationWithSubOrgs[]>();

  getOrganization: TOrgDetailsService["getOrganization"] = async () => {
    throw new Error("FakeOrgDetailsService.getOrganization not configured");
  };

  listUserOrganizations: TOrgDetailsService["listUserOrganizations"] = async () => [];

  listUserOrganizationsWithSubOrgs: TOrgDetailsService["listUserOrganizationsWithSubOrgs"] = async (userId) =>
    this.userOrgTrees.get(userId) ?? [];

  upgradePrivilegeSystem: TOrgDetailsService["upgradePrivilegeSystem"] = async () => {
    throw new Error("FakeOrgDetailsService.upgradePrivilegeSystem not configured");
  };
}
