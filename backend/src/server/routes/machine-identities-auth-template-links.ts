import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TAuthTemplateResolver } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionMachineIdentityAuthTemplateActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TIdentityAuthTemplateDALFactory } from "@app/ee/services/identity-auth-template/identity-auth-template-dal";

// Fills the Machine Identities template port from the EE auth template tables until those templates move into the
// domain. Same checks, order and messages as the legacy method services ran inline.
export const machineIdentitiesAuthTemplateResolver = ({
  identityAuthTemplateDAL,
  licenseService,
  orgPermissionService,
  kmsDataKeyService
}: {
  identityAuthTemplateDAL: Pick<TIdentityAuthTemplateDALFactory, "findByIdAndOrgId">;
  licenseService: Pick<TLicenseService, "getPlan">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
}): TAuthTemplateResolver => ({
  async resolveForLink({ actor, orgId, templateId, authMethod, notFoundLabel, isAlreadyLinked }) {
    const plan = await licenseService.getPlan(orgId);
    if (!isAlreadyLinked && !plan.has(PlanFeature.MachineIdentityAuthTemplates)) {
      throw new RuleViolationError({
        message:
          "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates."
      });
    }

    const orgPermission = await orgPermissionService.getOrgPermission({ actor, orgId });
    orgPermission.assert({
      action: OrgPermissionMachineIdentityAuthTemplateActions.AttachTemplates,
      subject: OrgPermissionSubjects.MachineIdentityAuthTemplate
    });

    const template = await identityAuthTemplateDAL.findByIdAndOrgId(templateId, orgId);
    if (!template || template.authMethod !== authMethod) {
      throw new EntityNotFoundError({ message: `${notFoundLabel} auth template with ID '${templateId}' not found` });
    }

    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const fields = JSON.parse(decryptor({ cipherTextBlob: template.templateFields }).toString()) as Record<
      string,
      unknown
    >;
    return {
      id: template.id,
      name: template.name,
      authMethod,
      updatedAt: template.updatedAt,
      fields,
      gatewayId: template.gatewayId ?? null,
      gatewayV2Id: template.gatewayV2Id ?? null,
      gatewayPoolId: template.gatewayPoolId ?? null
    };
  },

  async findName({ orgId, templateId }) {
    const template = await identityAuthTemplateDAL.findByIdAndOrgId(templateId, orgId);
    return template?.name;
  }
});
