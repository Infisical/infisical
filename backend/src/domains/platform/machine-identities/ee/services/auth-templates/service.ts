import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TActorGrantsService } from "@app/domains/platform/access-control/ce/module";
import {
  getMissingGatewayMessage,
  TGatewayAttachService,
  TGatewayReadService
} from "@app/domains/platform/gateway/ce/module";
import { InstanceAdminAccess, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { Plan, PlanFeature, ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermission,
  OrgPermissionGatewayActions,
  OrgPermissionGatewayPoolActions,
  OrgPermissionIdentityActions,
  OrgPermissionMachineIdentityAuthTemplateActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { withKubernetesHostScheme } from "@app/lib/credential-checks/kubernetes";

import { KubernetesTokenReviewMode, validateKubernetesConnectionFields } from "../../../ce/models/kubernetes-auth";
import { AUTH_TEMPLATE_PLAN_MESSAGE } from "../../../ce/services/auth-template-links/service";
import {
  AuthTemplateMethod,
  TAuthTemplateResolver,
  TFolderGrantPermissions,
  TKubernetesTemplatePatch,
  TLdapTemplatePatch,
  TLinkedAuthTemplate,
  TOidcTemplatePatch
} from "../../../ce/services/dependencies";
import { assertIdentityAuthAccessAllowed } from "../../../ce/services/helpers/identity-auth-permission";
import { AuthTemplate, TAuthTemplateGatewayColumns, TAuthTemplateView } from "../../models/auth-template";
import { TAuthTemplateStore, TAuthTemplateUsage, TMachineIdentitiesEeStores, TTemplateUrlGuard } from "../dependencies";

type TLdapTemplateFields = {
  url: string;
  bindDN: string;
  bindPass: string;
  searchBase: string;
  ldapCaCertificate?: string;
};

type TKubernetesTemplateFields = {
  tokenReviewMode: KubernetesTokenReviewMode;
  kubernetesHost?: string | null;
  caCert?: string;
  verifyTlsCertificate?: boolean;
  tokenReviewerJwt?: string;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  allowedAudience?: string;
};

type TOidcTemplateFields = {
  oidcDiscoveryUrl: string;
  boundIssuer: string;
  boundAudiences?: string;
  caCert?: string;
};

type TCipher = Awaited<ReturnType<TKmsDataKeyService["createCipherPairWithDataKey"]>>;

// The configs a template's edit or delete wrote, for the router's per-identity audit entries. templateName is the
// name the template had before the edit.
export type TAuthTemplatePropagation = {
  authMethod: string;
  templateId: string;
  templateName: string;
  identities: { identityId: string; identityName?: string }[];
};

export type TAuthTemplateService = TAuthTemplateResolver & {
  createTemplate(input: {
    actor: TActorContext;
    name: string;
    authMethod: string;
    templateFields: Record<string, unknown>;
  }): Promise<TAuthTemplateView>;
  // A field patch is copied into every linked config in the same transaction.
  updateTemplate(input: {
    actor: TActorContext;
    templateId: string;
    name?: string;
    templateFields?: Record<string, unknown>;
  }): Promise<{ template: TAuthTemplateView; propagation: TAuthTemplatePropagation }>;
  // Linked configs keep the settings they copied, so their identities keep logging in.
  deleteTemplate(input: {
    actor: TActorContext;
    templateId: string;
  }): Promise<{ template: { id: string; name: string }; propagation: TAuthTemplatePropagation }>;
  getTemplate(input: { actor: TActorContext; templateId: string }): Promise<TAuthTemplateView>;
  listTemplates(input: {
    actor: TActorContext;
    limit?: number;
    offset?: number;
    search?: string;
  }): Promise<{ templates: TAuthTemplateView[]; totalCount: number }>;
  listTemplatesByAuthMethod(input: { actor: TActorContext; authMethod: string }): Promise<TAuthTemplateView[]>;
  listTemplateUsages(input: { actor: TActorContext; templateId: string }): Promise<TAuthTemplateUsage[]>;
  unlinkTemplateUsages(input: {
    actor: TActorContext;
    templateId: string;
    identityIds: string[];
  }): Promise<TAuthTemplatePropagation>;
};

const TEMPLATE_NOT_FOUND = "Template not found";

const isDirectDial = (fields: TKubernetesTemplateFields) =>
  fields.tokenReviewMode === KubernetesTokenReviewMode.Api &&
  Boolean(fields.kubernetesHost) &&
  !fields.gatewayId &&
  !fields.gatewayPoolId;

function assertTemplateAction(permission: OrgPermission, action: OrgPermissionMachineIdentityAuthTemplateActions) {
  permission.assert({ action, subject: OrgPermissionSubjects.MachineIdentityAuthTemplate });
}

function assertKubernetesConnection(fields: TKubernetesTemplateFields) {
  const [issue] = validateKubernetesConnectionFields(fields);
  if (issue) throw new RuleViolationError({ message: issue.message });
}

function linkStoreOf(stores: TMachineIdentitiesEeStores, authMethod: string) {
  if (authMethod === AuthTemplateMethod.Ldap) return stores.ldapAuthStore;
  if (authMethod === AuthTemplateMethod.Oidc) return stores.oidcAuthStore;
  return stores.kubernetesAuthStore;
}

function buildPropagation(
  template: AuthTemplate,
  identityIds: string[],
  linkedIdentities: TAuthTemplateUsage[]
): TAuthTemplatePropagation {
  const nameById = new Map(linkedIdentities.map(({ identityId, identityName }) => [identityId, identityName]));
  return {
    authMethod: template.authMethod,
    templateId: template.id,
    templateName: template.name,
    identities: identityIds.map((identityId) => ({ identityId, identityName: nameById.get(identityId) }))
  };
}

export class AuthTemplateService implements TAuthTemplateService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TMachineIdentitiesEeStores>,
    private readonly authTemplateStore: TAuthTemplateStore,
    private readonly urlGuard: TTemplateUrlGuard,
    private readonly orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission" | "getGrantPermissions">,
    private readonly projectPermissionService: Pick<TProjectPermissionService, "getGrantPermissions">,
    private readonly folderGrantPermissions: TFolderGrantPermissions,
    private readonly actorGrantsService: Pick<TActorGrantsService, "getActorGrants">,
    private readonly instanceConfigService: Pick<TInstanceConfigService, "findInstanceAdminIdentityIds">,
    private readonly licenseService: Pick<TLicenseService, "getPlan" | "getResourceLimits">,
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">,
    private readonly gatewayReadService: Pick<TGatewayReadService, "findGatewayById" | "findPoolById">,
    private readonly gatewayAttachService: Pick<TGatewayAttachService, "assertIndividualGatewayAllowed">
  ) {}

  async createTemplate({
    actor,
    name,
    authMethod,
    templateFields
  }: {
    actor: TActorContext;
    name: string;
    authMethod: string;
    templateFields: Record<string, unknown>;
  }): Promise<TAuthTemplateView> {
    const orgId = actor.org.id;
    const plan = await this.checkPlan(orgId);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    assertTemplateAction(permission, OrgPermissionMachineIdentityAuthTemplateActions.CreateTemplates);

    const limits = await this.licenseService.getResourceLimits(orgId);
    if (limits.max(ResourceLimit.IdentityAuthTemplatesPerOrg) !== null) {
      limits.assertWithin({
        limit: ResourceLimit.IdentityAuthTemplatesPerOrg,
        used: await this.authTemplateStore.countInOrgTree(actor.org.rootOrgId, { readFrom: ReadFrom.Primary }),
        describe: (max) =>
          `Your organization and its sub-organizations already have the maximum of ${max} machine identity auth templates. Delete templates you no longer use before creating another.`
      });
    }

    let fields = templateFields;
    let gatewayColumns: TAuthTemplateGatewayColumns = { gatewayId: null, gatewayV2Id: null, gatewayPoolId: null };
    if (authMethod === AuthTemplateMethod.Kubernetes) {
      const kubernetesFields = templateFields as TKubernetesTemplateFields;
      const normalized: TKubernetesTemplateFields = {
        ...kubernetesFields,
        verifyTlsCertificate: kubernetesFields.verifyTlsCertificate ?? Boolean(kubernetesFields.caCert?.length)
      };
      assertKubernetesConnection(normalized);
      // A host behind a gateway may be private; one the platform dials itself may not. The stored host may omit its
      // scheme, so it is checked as the dial sites will send it.
      if (isDirectDial(normalized)) {
        await this.urlGuard.assertAllowed(withKubernetesHostScheme(normalized.kubernetesHost as string));
      }
      if (normalized.gatewayId || normalized.gatewayPoolId) {
        gatewayColumns = await this.resolveGateway({ fields: normalized, orgId, plan, permission });
      }
      fields = normalized;
    }
    if (authMethod === AuthTemplateMethod.Oidc) {
      await this.urlGuard.assertResolvable(
        (templateFields as TOidcTemplateFields).oidcDiscoveryUrl,
        "OIDC discovery URL"
      );
    }
    if (authMethod === AuthTemplateMethod.Ldap) {
      // Attaching LDAP auth refuses a private URL but trusts a template's, so it is checked here.
      await this.urlGuard.assertResolvable((templateFields as TLdapTemplateFields).url, "LDAP URL");
    }

    const { encryptor } = await this.orgCipher(orgId);
    const storedFields = AuthTemplate.toStoredFields(fields);
    const template = await this.authTemplateStore.insert(
      AuthTemplate.create({
        orgId,
        name,
        authMethod,
        encryptedFields: encryptor({ plainText: Buffer.from(JSON.stringify(storedFields)) }).cipherTextBlob,
        gatewayV2Id: gatewayColumns.gatewayV2Id,
        gatewayPoolId: gatewayColumns.gatewayPoolId
      })
    );
    return template.view(template.withGatewayFields(storedFields));
  }

  async updateTemplate({
    actor,
    templateId,
    name,
    templateFields
  }: {
    actor: TActorContext;
    templateId: string;
    name?: string;
    templateFields?: Record<string, unknown>;
  }): Promise<{ template: TAuthTemplateView; propagation: TAuthTemplatePropagation }> {
    const plan = await this.checkPlan(actor.org.id);
    const template = await this.findTemplate(templateId, actor.org.id);
    const { orgId, authMethod } = template;
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    assertTemplateAction(permission, OrgPermissionMachineIdentityAuthTemplateActions.EditTemplates);

    const cipher = await this.orgCipher(orgId);
    const { encryptor } = cipher;
    const fieldPatch = templateFields && Object.keys(templateFields).length > 0 ? templateFields : undefined;
    if (fieldPatch) template.assertPatchKeys(fieldPatch);

    // Read from the primary so a link that just committed is checked here rather than tripping the conflict check
    // inside the transaction.
    const linkedIdentities = fieldPatch
      ? await this.authTemplateStore.findUsages({ templateId, authMethod }, { readFrom: ReadFrom.Primary })
      : [];
    const checkedIdentityIds = linkedIdentities.map(({ identityId }) => identityId);
    await this.assertMayRewriteLinkedIdentities({ actor, template, linkedIdentities });

    const currentFields = template.withGatewayFields(this.decrypt(cipher, template));
    const mergedFields: Record<string, unknown> = fieldPatch ? { ...currentFields, ...fieldPatch } : currentFields;

    let gatewayColumnUpdate: TAuthTemplateGatewayColumns | undefined;
    let kubernetesPatch: TKubernetesTemplatePatch | undefined;
    let oidcPatch: TOidcTemplatePatch | undefined;
    let ldapPatch: TLdapTemplatePatch | undefined;

    if (fieldPatch && authMethod === AuthTemplateMethod.Kubernetes) {
      const merged = mergedFields as TKubernetesTemplateFields;
      const patch = fieldPatch as Partial<TKubernetesTemplateFields>;
      if (!("verifyTlsCertificate" in patch) && "caCert" in patch) {
        merged.verifyTlsCertificate = Boolean(patch.caCert?.length);
      }
      assertKubernetesConnection(merged);
      // Only a patch that names a gateway re-resolves and re-authorizes it; otherwise the columns stand, and their
      // foreign key keeps them pointing at a gateway that exists.
      if ("gatewayId" in patch || "gatewayPoolId" in patch) {
        gatewayColumnUpdate = await this.resolveGateway({
          fields: merged,
          orgId,
          plan,
          permission,
          previousGatewayId: template.gatewayColumns.gatewayV2Id
        });
      }
      // Every patch copies the merged host into the linked configs, and a gateway delete clears the columns without
      // this code running, so a private host left without its gateway is caught on any edit, not only a host edit.
      if (isDirectDial(merged)) {
        await this.urlGuard.assertAllowed(withKubernetesHostScheme(merged.kubernetesHost as string));
      }
      kubernetesPatch = {
        kubernetesHost: merged.kubernetesHost ?? null,
        tokenReviewMode: merged.tokenReviewMode,
        allowedAudience: merged.allowedAudience ?? "",
        verifyTlsCertificate: merged.verifyTlsCertificate ?? Boolean(merged.caCert?.length),
        encryptedKubernetesCaCertificate: merged.caCert
          ? encryptor({ plainText: Buffer.from(merged.caCert) }).cipherTextBlob
          : null,
        encryptedKubernetesTokenReviewerJwt: merged.tokenReviewerJwt
          ? encryptor({ plainText: Buffer.from(merged.tokenReviewerJwt) }).cipherTextBlob
          : null,
        isTokenReviewerJwtTemplateSourced: Boolean(merged.tokenReviewerJwt),
        ...(gatewayColumnUpdate ?? template.gatewayColumns)
      };
    }

    if (fieldPatch && authMethod === AuthTemplateMethod.Ldap) {
      const merged = mergedFields as TLdapTemplateFields;
      const current = currentFields as Partial<TLdapTemplateFields>;
      if (merged.url?.trim() !== current.url?.trim() && !("bindPass" in fieldPatch)) {
        throw new RuleViolationError({
          message:
            "Changing an LDAP auth template's URL requires supplying bindPass. The stored bind password cannot be read back, and the new URL is applied to every identity linked to this template."
        });
      }
      // LDAP copies only the patched keys, so an untouched URL never reaches the configs.
      if ("url" in fieldPatch) await this.urlGuard.assertResolvable(merged.url, "LDAP URL");
      const encrypt = (value: string) => encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
      ldapPatch = {
        ...("url" in fieldPatch && { url: merged.url }),
        ...("searchBase" in fieldPatch && { searchBase: merged.searchBase }),
        ...("bindDN" in fieldPatch && { encryptedBindDN: encrypt(merged.bindDN) }),
        ...("bindPass" in fieldPatch && { encryptedBindPass: encrypt(merged.bindPass) }),
        ...("ldapCaCertificate" in fieldPatch && {
          encryptedLdapCaCertificate: encrypt(merged.ldapCaCertificate || "")
        })
      };
    }

    if (fieldPatch && authMethod === AuthTemplateMethod.Oidc) {
      const merged = mergedFields as TOidcTemplateFields;
      // Every patch copies the whole merged connection, so the URL is checked on each one.
      await this.urlGuard.assertResolvable(merged.oidcDiscoveryUrl, "OIDC discovery URL");
      oidcPatch = {
        oidcDiscoveryUrl: merged.oidcDiscoveryUrl,
        boundIssuer: merged.boundIssuer,
        boundAudiences: merged.boundAudiences ?? "",
        encryptedCaCertificate: merged.caCert
          ? encryptor({ plainText: Buffer.from(merged.caCert) }).cipherTextBlob
          : null
      };
    }

    const { updated, propagatedIdentityIds } = await this.transactionRunner.run(async ({ stores }) => {
      if (fieldPatch) {
        // The template row is locked before the configs, the order a link takes them in.
        const locked = await stores.authTemplateStore.findByIdForUpdate(templateId);
        if (!locked) throw new EntityNotFoundError({ message: TEMPLATE_NOT_FOUND });
        const currentUsages = await stores.authTemplateStore.findUsages({ templateId, authMethod });
        template.assertNoLinksSince(
          checkedIdentityIds,
          currentUsages.map(({ identityId }) => identityId)
        );
      }

      const written = await stores.authTemplateStore.update(templateId, {
        name,
        ...(fieldPatch && {
          encryptedFields: encryptor({
            plainText: Buffer.from(JSON.stringify(AuthTemplate.toStoredFields(mergedFields)))
          }).cipherTextBlob
        }),
        gatewayColumns: gatewayColumnUpdate
      });
      if (!written) throw new EntityNotFoundError({ message: TEMPLATE_NOT_FOUND });

      const link = { templateId, identityIds: checkedIdentityIds };
      let identityIds: string[] = [];
      if (ldapPatch && Object.keys(ldapPatch).length > 0) {
        identityIds = await stores.ldapAuthStore.applyTemplateFields(link, ldapPatch);
      }
      if (kubernetesPatch) identityIds = await stores.kubernetesAuthStore.applyTemplateFields(link, kubernetesPatch);
      if (oidcPatch) identityIds = await stores.oidcAuthStore.applyTemplateFields(link, oidcPatch);
      return { updated: written, propagatedIdentityIds: identityIds };
    });

    return {
      template: updated.view(mergedFields),
      propagation: buildPropagation(template, propagatedIdentityIds, linkedIdentities)
    };
  }

  async deleteTemplate({
    actor,
    templateId
  }: {
    actor: TActorContext;
    templateId: string;
  }): Promise<{ template: { id: string; name: string }; propagation: TAuthTemplatePropagation }> {
    await this.checkPlan(actor.org.id);
    const template = await this.findTemplate(templateId, actor.org.id);
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId: template.orgId });
    assertTemplateAction(permission, OrgPermissionMachineIdentityAuthTemplateActions.DeleteTemplates);
    const linkedIdentities = await this.findSupportedUsages(template);

    const unlinkedIdentityIds = await this.transactionRunner.run(async ({ stores }) => {
      const locked = await stores.authTemplateStore.findByIdForUpdate(templateId);
      if (!locked) throw new EntityNotFoundError({ message: TEMPLATE_NOT_FOUND });
      const identityIds = await linkStoreOf(stores, template.authMethod).unlinkTemplate({ templateId });
      await stores.authTemplateStore.deleteById(templateId);
      return identityIds;
    });

    return {
      template: { id: template.id, name: template.name },
      propagation: buildPropagation(template, unlinkedIdentityIds, linkedIdentities)
    };
  }

  async getTemplate({ actor, templateId }: { actor: TActorContext; templateId: string }): Promise<TAuthTemplateView> {
    await this.checkPlan(actor.org.id);
    const template = await this.findTemplate(templateId, actor.org.id);
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId: template.orgId });
    assertTemplateAction(permission, OrgPermissionMachineIdentityAuthTemplateActions.ListTemplates);
    const cipher = await this.orgCipher(template.orgId);
    return template.view(template.withGatewayFields(this.decrypt(cipher, template)));
  }

  async listTemplates({
    actor,
    limit,
    offset,
    search
  }: {
    actor: TActorContext;
    limit?: number;
    offset?: number;
    search?: string;
  }): Promise<{ templates: TAuthTemplateView[]; totalCount: number }> {
    await this.checkPlan(actor.org.id);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    assertTemplateAction(permission, OrgPermissionMachineIdentityAuthTemplateActions.ListTemplates);
    const { templates, totalCount } = await this.authTemplateStore.listByOrg(actor.org.id, { limit, offset, search });
    const cipher = await this.orgCipher(actor.org.id);
    return {
      totalCount,
      templates: templates.map((template) => template.view(template.withGatewayFields(this.decrypt(cipher, template))))
    };
  }

  async listTemplatesByAuthMethod({
    actor,
    authMethod
  }: {
    actor: TActorContext;
    authMethod: string;
  }): Promise<TAuthTemplateView[]> {
    await this.checkPlan(actor.org.id);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    assertTemplateAction(permission, OrgPermissionMachineIdentityAuthTemplateActions.AttachTemplates);
    const templates = await this.authTemplateStore.listByAuthMethod({ orgId: actor.org.id, authMethod });
    const cipher = await this.orgCipher(actor.org.id);
    return templates.map((template) => template.view(template.withGatewayFields(this.decrypt(cipher, template))));
  }

  async listTemplateUsages({
    actor,
    templateId
  }: {
    actor: TActorContext;
    templateId: string;
  }): Promise<TAuthTemplateUsage[]> {
    await this.checkPlan(actor.org.id);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    assertTemplateAction(permission, OrgPermissionMachineIdentityAuthTemplateActions.ListTemplates);
    const template = await this.findTemplate(templateId, actor.org.id);
    return this.findSupportedUsages(template);
  }

  async unlinkTemplateUsages({
    actor,
    templateId,
    identityIds
  }: {
    actor: TActorContext;
    templateId: string;
    identityIds: string[];
  }): Promise<TAuthTemplatePropagation> {
    await this.checkPlan(actor.org.id);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    assertTemplateAction(permission, OrgPermissionMachineIdentityAuthTemplateActions.UnlinkTemplates);
    const template = await this.findTemplate(templateId, actor.org.id);
    const linkedIdentities = await this.findSupportedUsages(template);
    const unlinkedIdentityIds = await this.transactionRunner.run(({ stores }) =>
      linkStoreOf(stores, template.authMethod).unlinkTemplate({ templateId, identityIds })
    );
    return buildPropagation(template, unlinkedIdentityIds, linkedIdentities);
  }

  // In order, as the legacy method services ran it: the plan (skipped for a template the config already links, so
  // routine edits keep working after the plan drops the feature), AttachTemplates, then the template with this method.
  async resolveForLink({
    actor,
    orgId,
    templateId,
    authMethod,
    notFoundLabel,
    isAlreadyLinked
  }: {
    actor: TActorContext;
    orgId: string;
    templateId: string;
    authMethod: AuthTemplateMethod;
    notFoundLabel: string;
    isAlreadyLinked?: boolean;
  }): Promise<TLinkedAuthTemplate> {
    const plan = await this.licenseService.getPlan(orgId);
    if (!isAlreadyLinked && !plan.has(PlanFeature.MachineIdentityAuthTemplates)) {
      throw new RuleViolationError({ message: AUTH_TEMPLATE_PLAN_MESSAGE });
    }
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    assertTemplateAction(permission, OrgPermissionMachineIdentityAuthTemplateActions.AttachTemplates);

    const template = await this.authTemplateStore.findInOrg({ id: templateId, orgId });
    if (!template || template.authMethod !== authMethod) {
      throw new EntityNotFoundError({ message: `${notFoundLabel} auth template with ID '${templateId}' not found` });
    }
    const cipher = await this.orgCipher(orgId);
    return {
      id: template.id,
      name: template.name,
      authMethod,
      updatedAt: template.updatedAt,
      fields: this.decrypt(cipher, template),
      ...template.gatewayColumns
    };
  }

  async findName({ orgId, templateId }: { orgId: string; templateId: string }): Promise<string | undefined> {
    const template = await this.authTemplateStore.findInOrg({ id: templateId, orgId });
    return template?.name;
  }

  private async checkPlan(orgId: string): Promise<Plan> {
    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.MachineIdentityAuthTemplates)) {
      throw new RuleViolationError({ message: AUTH_TEMPLATE_PLAN_MESSAGE });
    }
    return plan;
  }

  private async findTemplate(templateId: string, orgId: string): Promise<AuthTemplate> {
    const template = await this.authTemplateStore.findInOrg({ id: templateId, orgId });
    if (!template) throw new EntityNotFoundError({ message: TEMPLATE_NOT_FOUND });
    return template;
  }

  // A method without a config store would leave its linked identities pointing at a deleted template.
  private async findSupportedUsages(template: AuthTemplate): Promise<TAuthTemplateUsage[]> {
    if (!AuthTemplate.isSupportedMethod(template.authMethod)) {
      throw new RuleViolationError({
        message: `Templates with auth method '${template.authMethod}' are not supported`
      });
    }
    return this.authTemplateStore.findUsages({ templateId: template.id, authMethod: template.authMethod });
  }

  private async orgCipher(orgId: string): Promise<TCipher> {
    return this.kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });
  }

  // eslint-disable-next-line class-methods-use-this
  private decrypt({ decryptor }: TCipher, template: AuthTemplate): Record<string, unknown> {
    return JSON.parse(decryptor({ cipherTextBlob: template.encryptedFields }).toString()) as Record<string, unknown>;
  }

  // A field patch rewrites every linked identity's auth, so EditTemplates alone would let an editor point them at an
  // LDAP server or OIDC issuer they control and log in as them. A server admin identity is changed only by a server
  // admin.
  private async assertMayRewriteLinkedIdentities({
    actor,
    template,
    linkedIdentities
  }: {
    actor: TActorContext;
    template: AuthTemplate;
    linkedIdentities: TAuthTemplateUsage[];
  }): Promise<void> {
    if (linkedIdentities.length > 0 && !InstanceAdminAccess.of(actor.principal).isHeld) {
      const adminIds = new Set(
        await this.instanceConfigService.findInstanceAdminIdentityIds(
          linkedIdentities.map(({ identityId }) => identityId)
        )
      );
      const adminIdentity = linkedIdentities.find(({ identityId }) => adminIds.has(identityId));
      if (adminIdentity) {
        throw new PermissionDeniedError({
          message: `Auth template '${template.name}' is linked to server admin identity '${adminIdentity.identityName}'. Ask a server admin to update it, or unlink the identity from the template first.`
        });
      }
    }
    for (const { identityId, identityName, identityProjectId } of linkedIdentities) {
      // eslint-disable-next-line no-await-in-loop
      await assertIdentityAuthAccessAllowed(
        {
          orgPermissionService: this.orgPermissionService,
          projectPermissionService: this.projectPermissionService,
          folderGrantPermissions: this.folderGrantPermissions,
          actorGrantsService: this.actorGrantsService
        },
        {
          identityId,
          identityName,
          orgId: template.orgId,
          projectId: identityProjectId,
          action: OrgPermissionIdentityActions.EditAuth,
          baseMessage: "Failed to update auth template linked to identity with more privileged role",
          actor
        }
      );
    }
  }

  // A template cannot carry a gateway its author could not attach directly. Answers the columns the gateway resolves
  // to; a gateway edit also clears the retired v1 pin, or a v1-pinned template could never be repointed.
  private async resolveGateway({
    fields: { gatewayId, gatewayPoolId },
    orgId,
    plan,
    permission,
    previousGatewayId
  }: {
    fields: TKubernetesTemplateFields;
    orgId: string;
    plan: Plan;
    permission: OrgPermission;
    previousGatewayId?: string | null;
  }): Promise<TAuthTemplateGatewayColumns> {
    if (gatewayId) {
      if (!plan.has(PlanFeature.Gateway)) {
        throw new RuleViolationError({
          message:
            "Your current plan does not support gateway usage with identity k8s auth. Please upgrade your plan or contact Infisical Sales for assistance."
        });
      }
      permission.assert({ action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway });
    }
    if (gatewayPoolId) {
      if (!plan.has(PlanFeature.GatewayPool)) {
        throw new RuleViolationError({
          message: "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan."
        });
      }
      permission.assert({
        action: OrgPermissionGatewayPoolActions.AttachGatewayPools,
        subject: OrgPermissionSubjects.GatewayPool
      });
    }
    await this.gatewayAttachService.assertIndividualGatewayAllowed({
      orgId,
      gatewayId,
      ...(previousGatewayId !== undefined && { previousGatewayId })
    });

    let gatewayV2Id: string | null = null;
    if (gatewayId && !gatewayPoolId) {
      const gateway = await this.gatewayReadService.findGatewayById({ gatewayId, orgId });
      if (!gateway) throw new RuleViolationError({ message: getMissingGatewayMessage(gatewayId) });
      gatewayV2Id = gatewayId;
    }
    if (gatewayPoolId) {
      const pool = await this.gatewayReadService.findPoolById({ poolId: gatewayPoolId, orgId });
      if (!pool) {
        throw new RuleViolationError({
          message: `Gateway pool with ID '${gatewayPoolId}' was not found in this organization. Select an existing gateway pool for the template.`
        });
      }
    }
    return { gatewayId: null, gatewayV2Id, gatewayPoolId: gatewayPoolId ?? null };
  }
}
