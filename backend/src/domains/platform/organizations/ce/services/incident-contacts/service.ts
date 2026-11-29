import { OrganizationActionScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { IncidentContact } from "../../models/incident-contact";
import { OrgPermissionActions, OrgPermissionSubjects } from "../../models/permissions/org-permission-set";
import { TIncidentContactStore } from "../dependencies";
import { TOrgPermissionService } from "../org-permission/service";

export type TIncidentContactsInput = { actor: TActorContext; orgId: string };

export type TIncidentContactsService = {
  list(input: TIncidentContactsInput): Promise<IncidentContact[]>;
  create(input: TIncidentContactsInput & { email: string }): Promise<IncidentContact>;
  delete(input: TIncidentContactsInput & { incidentContactId: string }): Promise<IncidentContact>;
};

// Each write is one statement, so no transaction. Only the root org manages them; a sub-org can read its own.
export class IncidentContactsService implements TIncidentContactsService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly incidentContactStore: TIncidentContactStore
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
    if (await this.incidentContactStore.findByEmail(orgId, email)) {
      throw new RuleViolationError({ message: "Incident contact already exists", name: "Incident contact exist" });
    }
    return this.incidentContactStore.insert(IncidentContact.create({ orgId, email }));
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
