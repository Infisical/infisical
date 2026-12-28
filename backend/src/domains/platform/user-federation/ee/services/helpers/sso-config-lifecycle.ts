import { OrganizationActionScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { Plan, PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSsoActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { SsoProvider } from "@app/lib/types";

import { SsoConfigChange, TSsoConfigMetrics, TUserFederationEeStores } from "../dependencies";
import { SsoConfigGuards, TSsoConfigOrg } from "./sso-config-guards";
import { SsoConfigWrites } from "./sso-config-writes";

type TSsoConfigModel = { readonly id: string; readonly isActive: boolean; toJSON(): object };

type TSsoConfigStore<TConfig extends TSsoConfigModel> = {
  findByOrgId(orgId: string, options?: TReadOptions): Promise<TConfig | null>;
  insert(config: TConfig): Promise<TConfig>;
  saveConfiguration(config: TConfig): Promise<TConfig | null>;
  delete(id: string): Promise<TConfig | null>;
};

export type TSsoConfigStores = Pick<TUserFederationEeStores, "samlConfigStore" | "oidcConfigStore" | "ldapConfigStore">;

export type TSsoConfigResult<TConfig extends TSsoConfigModel> = ReturnType<TConfig["toJSON"]> & {
  organizationName: string;
};

// What sets one SSO method's config lifecycle apart. The messages and the order of the checks are the ones each
// method's legacy route answered with, which differ between methods.
export type TSsoConfigProvider<TConfig extends TSsoConfigModel> = {
  method: SsoProvider;
  planFeature: PlanFeature;
  planRestriction: { [SsoConfigChange.Create]: string; [SsoConfigChange.Update]: string };
  permissions: Record<
    SsoConfigChange,
    {
      action: OrgPermissionSsoActions | OrgPermissionActions;
      subject: OrgPermissionSubjects.Sso | OrgPermissionSubjects.Ldap;
    }
  >;
  configNotFound(orgId: string): Error;
  orgNotFound(orgId: string): Error;
  // OIDC finds the org before it checks the plan and the permission.
  findsOrgFirst?: boolean;
  // LDAP refuses activating under Google SSO enforcement before it looks the config up.
  checksGoogleSsoBeforeConfigLookup?: boolean;
  // The method's store, in the pool bundle or the transaction's.
  store(stores: TSsoConfigStores): TSsoConfigStore<TConfig>;
};

type TChangeContext = { org: TSsoConfigOrg; plan: Plan };

// The create, update and delete pipeline SAML, OIDC and LDAP configs share: permission, plan, org, verified email
// domain, Google SSO and one-active-method checks, the write with enforcement turned off in its transaction, and the
// metric. Each method's service supplies its validation, encryption and model changes as steps.
export class SsoConfigLifecycle {
  constructor(
    private readonly stores: TSsoConfigStores,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly guards: SsoConfigGuards,
    private readonly configWrites: SsoConfigWrites,
    private readonly metrics: TSsoConfigMetrics
  ) {}

  async create<TConfig extends TSsoConfigModel>(
    provider: TSsoConfigProvider<TConfig>,
    actor: TActorContext,
    {
      isActive,
      assertBeforeActivation,
      build
    }: {
      isActive: boolean;
      // Checks that come before the one-active-method check.
      assertBeforeActivation?: () => void;
      // Validates, encrypts and builds the config to insert.
      build: (context: TChangeContext) => Promise<TConfig>;
    }
  ): Promise<TSsoConfigResult<TConfig>> {
    const orgId = actor.org.id;
    const context = await this.authorizeChange(provider, actor, SsoConfigChange.Create);
    await this.guards.assertVerifiedEmailDomain(orgId);
    if (isActive) context.org.ssoSettings.assertCanActivateConfig(provider.method);
    assertBeforeActivation?.();
    if (isActive) await this.guards.assertCanActivate(orgId, provider.method);

    const config = await build(context);
    const created = await provider.store(this.stores).insert(config);
    this.metrics.recordConfigChange({ provider: provider.method, action: SsoConfigChange.Create, orgId });
    return { ...(created.toJSON() as ReturnType<TConfig["toJSON"]>), organizationName: context.org.name };
  }

  async update<TConfig extends TSsoConfigModel>(
    provider: TSsoConfigProvider<TConfig>,
    actor: TActorContext,
    {
      isActive,
      reconfigure
    }: {
      isActive: boolean | undefined;
      // Validates and applies the change to the config; answers whether enforcement must be turned off.
      reconfigure: (config: TConfig, context: TChangeContext) => Promise<{ enforcementMustBeDisabled: boolean }>;
    }
  ): Promise<TSsoConfigResult<TConfig> & { ssoEnforcementDisabled: boolean }> {
    const orgId = actor.org.id;
    const context = await this.authorizeChange(provider, actor, SsoConfigChange.Update);
    const assertGoogleSsoAllows = () => {
      if (isActive) context.org.ssoSettings.assertCanActivateConfig(provider.method);
    };

    if (provider.checksGoogleSsoBeforeConfigLookup) assertGoogleSsoAllows();
    const config = await this.findForWrite(provider, orgId);
    if (!provider.checksGoogleSsoBeforeConfigLookup) assertGoogleSsoAllows();
    if (isActive && !config.isActive) await this.guards.assertCanActivate(orgId, provider.method);

    const { enforcementMustBeDisabled } = await reconfigure(config, context);
    const { saved, ssoEnforcementDisabled } = await this.configWrites.save(orgId, enforcementMustBeDisabled, (stores) =>
      provider.store(stores).saveConfiguration(config)
    );
    if (!saved) throw provider.configNotFound(orgId);

    this.metrics.recordConfigChange({ provider: provider.method, action: SsoConfigChange.Update, orgId });
    return {
      ...(saved.toJSON() as ReturnType<TConfig["toJSON"]>),
      organizationName: context.org.name,
      ssoEnforcementDisabled
    };
  }

  async delete<TConfig extends TSsoConfigModel>(
    provider: TSsoConfigProvider<TConfig>,
    actor: TActorContext,
    // Checks that need the config and the org before it is deleted.
    assertDeletable?: (config: TConfig, org: TSsoConfigOrg | null) => Promise<void>
  ): Promise<TSsoConfigResult<TConfig>> {
    const orgId = actor.org.id;
    await this.assertAllowed(provider, actor, SsoConfigChange.Delete);

    const config = await this.findForWrite(provider, orgId);
    const org = await this.guards.findOrg(orgId);
    await assertDeletable?.(config, org);

    const deleted = await this.configWrites.delete(orgId, config.isActive, (stores) =>
      provider.store(stores).delete(config.id)
    );
    if (!deleted) throw provider.configNotFound(orgId);

    this.metrics.recordConfigChange({ provider: provider.method, action: SsoConfigChange.Delete, orgId });
    return { ...(deleted.toJSON() as ReturnType<TConfig["toJSON"]>), organizationName: org?.name ?? "" };
  }

  private async authorizeChange<TConfig extends TSsoConfigModel>(
    provider: TSsoConfigProvider<TConfig>,
    actor: TActorContext,
    change: SsoConfigChange.Create | SsoConfigChange.Update
  ): Promise<TChangeContext> {
    const orgId = actor.org.id;
    if (provider.findsOrgFirst) {
      const org = await this.findOrg(provider, orgId);
      const plan = await this.assertPlanAllows(provider, orgId, change);
      await this.assertAllowed(provider, actor, change);
      return { org, plan };
    }

    await this.assertAllowed(provider, actor, change);
    const plan = await this.assertPlanAllows(provider, orgId, change);
    return { org: await this.findOrg(provider, orgId), plan };
  }

  private async assertAllowed<TConfig extends TSsoConfigModel>(
    provider: TSsoConfigProvider<TConfig>,
    actor: TActorContext,
    change: SsoConfigChange
  ): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert(provider.permissions[change]);
  }

  private async assertPlanAllows<TConfig extends TSsoConfigModel>(
    provider: TSsoConfigProvider<TConfig>,
    orgId: string,
    change: SsoConfigChange.Create | SsoConfigChange.Update
  ): Promise<Plan> {
    const plan = await this.licenseService.getPlan(orgId);
    plan.assert(provider.planFeature, provider.planRestriction[change]);
    return plan;
  }

  private async findOrg<TConfig extends TSsoConfigModel>(
    provider: TSsoConfigProvider<TConfig>,
    orgId: string
  ): Promise<TSsoConfigOrg> {
    const org = await this.guards.findOrg(orgId);
    if (!org) throw provider.orgNotFound(orgId);
    return org;
  }

  // The primary: the write is built from this read, and a replica may lag the last write.
  private async findForWrite<TConfig extends TSsoConfigModel>(
    provider: TSsoConfigProvider<TConfig>,
    orgId: string
  ): Promise<TConfig> {
    const config = await provider.store(this.stores).findByOrgId(orgId, { readFrom: ReadFrom.Primary });
    if (!config) throw provider.configNotFound(orgId);
    return config;
  }
}
