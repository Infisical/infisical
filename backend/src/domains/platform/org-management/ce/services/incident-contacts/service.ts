import { OrganizationActionScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { IncidentContact } from "../../models/incident-contact";
import { TIncidentContactStore } from "../dependencies";

export type TIncidentContactsInput = { actor: TActorContext; orgId: string };

export type TIncidentContactsService = {
  list(input: TIncidentContactsInput): Promise<IncidentContact[]>;
  create(input: TIncidentContactsInput & { email: string }): Promise<IncidentContact>;
  delete(input: TIncidentContactsInput & { incidentContactId: string }): Promise<IncidentContact>;
};

// One statement per write, so no transaction. Only the root org manages them. A sub-org can read its own.
export class IncidentContactsService implements TIncidentContactsService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly incidentContactStore: TIncidentContactStore,
    private readonly licenseService: TLicenseService
  ) {}

  async list({ actor, orgId }: TIncidentContactsInput): Promise<IncidentContact[]> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.IncidentAccount });
    return this.incidentContactStore.listByOrg(orgId);
  }

  async create({ actor, orgId, email }: TIncidentContactsInput & { email: string }): Promise<IncidentContact> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.IncidentAccount });
    const contact = IncidentContact.create({ orgId, email });
    const limits = await this.licenseService.getResourceLimits(actor.org.rootOrgId);
    if (limits.max(ResourceLimit.IncidentContactsPerOrg) !== null) {
      limits.assertWithin({
        limit: ResourceLimit.IncidentContactsPerOrg,
        used: await this.incidentContactStore.countInOrgTree(actor.org.rootOrgId, { readFrom: ReadFrom.Primary }),
        describe: (max) =>
          `Your organization and its sub-organizations already have the maximum of ${max} incident contacts. Delete contacts you no longer need before adding another.`
      });
    }
    if (await this.incidentContactStore.findByEmail(orgId, contact.email)) {
      throw new RuleViolationError({ message: "Incident contact already exists", name: "Incident contact exist" });
    }
    return this.incidentContactStore.insert(contact);
  }

  async delete({
    actor,
    orgId,
    incidentContactId
  }: TIncidentContactsInput & { incidentContactId: string }): Promise<IncidentContact> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Delete, subject: OrgPermissionSubjects.IncidentAccount });
    const deleted = await this.incidentContactStore.deleteById(orgId, incidentContactId);
    if (!deleted) {
      throw new EntityNotFoundError({ message: `Incident contact with ID '${incidentContactId}' not found` });
    }
    return deleted;
  }
}
