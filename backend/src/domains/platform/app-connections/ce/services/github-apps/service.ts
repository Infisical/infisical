import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TGatewayAttachService, TGatewayReadService } from "@app/domains/platform/gateway/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { TUserPrincipal } from "@app/lib/auth/principal";
import { logger } from "@app/lib/logger";

import { ConnectionScope } from "../../models/connection-scope";
import { GitHubApp, TGitHubAppInstanceType, TGitHubAppSummary, TStoredGitHubAppSummary } from "../../models/github-app";
import { GitHubManifestState } from "../../models/github-manifest-state";
import {
  TAppConnectionsStores,
  TCipherPairSource,
  TConnectionProviderRegistry,
  TConvertedGitHubAppManifest,
  TGitHubAppManifest,
  TGitHubManifestClaimCache,
  TGitHubManifestStateSigner
} from "../dependencies";
import { TGitHubAppCredentialsService } from "../github-app-credentials/service";
import { encryptTexts } from "../helpers/connection-cipher";
import { ConnectionPermissions, orgConnectionCheck } from "../helpers/connection-permissions";
import { assertGatewayExists, assertMayAttachGateways, assertPlanAllowsGateways } from "../helpers/gateway-attachment";

export type TInitiateGitHubManifestDTO = {
  name: string;
  instanceType: TGitHubAppInstanceType;
  githubOrg?: string;
  githubHost?: string;
  installState: string;
  projectId?: string;
  gatewayId?: string;
  gatewayPoolId?: string;
};

export type THandleGitHubManifestCallbackDTO = {
  code: string;
  state: string;
  sessionActorFor: (principal: TUserPrincipal, orgId: string) => Promise<TActorContext>;
};

export type TGitHubAppsConfig = { siteUrl?: string };

export type TGitHubAppsService = {
  listGitHubApps(actor: TActorContext, projectId?: string): Promise<TGitHubAppSummary[]>;
  deleteGitHubApp(id: string, actor: TActorContext): Promise<TStoredGitHubAppSummary>;
  initiateManifestCreation(
    dto: TInitiateGitHubManifestDTO,
    actor: TActorContext
  ): Promise<{ state: string; manifest: TGitHubAppManifest; githubActionUrl: string }>;
  handleManifestCallback(
    dto: THandleGitHubManifestCallbackDTO
  ): Promise<{ redirectUrl: string; gitHubApp: TStoredGitHubAppSummary; actor: TActorContext }>;
};

const notFound = (id: string) =>
  new EntityNotFoundError({ message: `GitHub App with id ${id} not found in this organization.` });

export class GitHubAppsService implements TGitHubAppsService {
  constructor(
    private readonly stores: Pick<TAppConnectionsStores, "gitHubAppStore" | "appConnectionStore">,
    private readonly transactionRunner: TTransactionRunner<TAppConnectionsStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly connectionPermissions: ConnectionPermissions,
    private readonly userService: Pick<TUserService, "findUser">,
    private readonly kmsDataKeyService: TCipherPairSource,
    private readonly licenseService: Pick<TLicenseService, "getPlan">,
    private readonly gateway: {
      gatewayReadService: Pick<TGatewayReadService, "findGatewayById">;
      gatewayAttachService: Pick<
        TGatewayAttachService,
        "resolveAttachableGatewayFromPool" | "assertIndividualGatewayAllowed"
      >;
    },
    private readonly providers: Pick<
      TConnectionProviderRegistry,
      | "assertGitHubHostAllowed"
      | "buildGitHubAppRegistration"
      | "convertGitHubAppManifest"
      | "uninstallGitHubAppInstallations"
    >,
    private readonly credentialsService: Pick<TGitHubAppCredentialsService, "credentialsOf" | "findInstanceApp">,
    private readonly claimCache: TGitHubManifestClaimCache,
    private readonly stateSigner: TGitHubManifestStateSigner,
    private readonly config: TGitHubAppsConfig
  ) {}

  // Lets the manifest exchange route through a gateway when the GitHub host (e.g. a private GitHub Enterprise Server)
  // isn't directly reachable from the Infisical backend.
  private async assertGatewayConfigUsable(
    { gatewayId, gatewayPoolId }: { gatewayId?: string | null; gatewayPoolId?: string | null },
    actor: TActorContext
  ) {
    if (gatewayId) {
      await assertPlanAllowsGateways(this.licenseService, actor.org.id);
      assertMayAttachGateways(await this.orgPermissionService.getOrgPermission({ actor }));
      await assertGatewayExists(this.gateway.gatewayReadService, gatewayId, actor.org.id);
      await this.gateway.gatewayAttachService.assertIndividualGatewayAllowed({ orgId: actor.org.id, gatewayId });
      return;
    }
    if (gatewayPoolId) {
      await this.gateway.gatewayAttachService.resolveAttachableGatewayFromPool({
        poolId: gatewayPoolId,
        orgId: actor.org.id,
        actor
      });
    }
  }

  private async assertNameFree(name: string, scope: ConnectionScope) {
    const existing = await this.stores.gitHubAppStore.findByName({
      orgId: scope.orgId,
      projectId: scope.projectId,
      name
    });
    if (existing) throw GitHubApp.nameTakenError(name, scope);
  }

  async listGitHubApps(actor: TActorContext, projectId?: string) {
    await this.connectionPermissions.assertInScope(
      "Read",
      ConnectionScope.of({ orgId: actor.org.id, projectId }),
      actor
    );

    let includeOrgApps = true;
    if (projectId) {
      const permission = await this.orgPermissionService.getOrgPermission({ actor });
      includeOrgApps = permission.can(orgConnectionCheck("Connect"));
    }

    const orgId = actor.org.id;
    const orgApps = includeOrgApps ? await this.stores.gitHubAppStore.listByScope({ orgId, projectId: null }) : [];
    const projectApps = projectId ? await this.stores.gitHubAppStore.listByScope({ orgId, projectId }) : [];

    const countByAppId = await this.stores.appConnectionStore.countConnectionsPerGitHubApp(orgId);
    const summaries = [...orgApps, ...projectApps].map((app) => app.summary(countByAppId.get(app.id) ?? 0));

    const instanceApp = await this.credentialsService.findInstanceApp();
    if (!instanceApp) return summaries;

    return [GitHubApp.instanceAppSummary(instanceApp, orgId, countByAppId.get(null) ?? 0), ...summaries];
  }

  async deleteGitHubApp(id: string, actor: TActorContext) {
    const orgId = actor.org.id;
    const app = await this.stores.gitHubAppStore.findById(id, orgId);
    if (!app) throw notFound(id);

    await this.connectionPermissions.assertInScope("Delete", app.scope, actor);

    const deleted = await this.transactionRunner.run(async ({ stores }) => {
      const locked = await stores.gitHubAppStore.lockForUpdate(id, orgId);
      if (!locked) throw notFound(id);

      // Org-wide, since an org app is usable from every project.
      const connectionCounts = await stores.appConnectionStore.countConnectionsPerGitHubApp(orgId);
      locked.assertDeletable(connectionCounts.get(locked.id) ?? 0);

      await stores.gitHubAppStore.delete(locked);
      return locked;
    });

    // The deleted model still holds the encrypted key, and the scope's data key outlives the row. Unreadable
    // credentials only skip the uninstall: the app is already gone.
    const credentials = await this.credentialsService.credentialsOf(deleted).catch((err: unknown) => {
      logger.warn({ err, gitHubAppId: id }, `Skipped uninstalling a deleted GitHub App [gitHubAppId=${id}]`);
      return null;
    });
    if (credentials) await this.providers.uninstallGitHubAppInstallations(credentials, id);

    return deleted.summary(0);
  }

  async initiateManifestCreation(dto: TInitiateGitHubManifestDTO, actor: TActorContext) {
    const { name, instanceType, githubOrg, githubHost, installState, projectId, gatewayId, gatewayPoolId } = dto;

    const scope = ConnectionScope.of({ orgId: actor.org.id, projectId });
    await this.connectionPermissions.assertInScope("Create", scope, actor);
    this.providers.assertGitHubHostAllowed(githubHost);
    await this.assertGatewayConfigUsable({ gatewayId, gatewayPoolId }, actor);
    await this.assertNameFree(name, scope);

    const { siteUrl } = this.config;
    if (!siteUrl) {
      throw new RuleViolationError({
        message: "SITE_URL is not configured. Please set it in your environment to use GitHub App manifest creation."
      });
    }

    const state = GitHubManifestState.issue({
      scope,
      principal: actor.principal,
      name,
      instanceType,
      githubOrg,
      githubHost,
      gatewayId,
      gatewayPoolId,
      installState
    });
    const { manifest, actionUrl } = this.providers.buildGitHubAppRegistration({
      name,
      instanceType,
      githubOrg,
      githubHost,
      siteUrl
    });

    return { state: this.stateSigner.sign(state), manifest, githubActionUrl: actionUrl };
  }

  async handleManifestCallback({ code, state: token, sessionActorFor }: THandleGitHubManifestCallbackDTO) {
    const { siteUrl } = this.config;
    if (!siteUrl) {
      throw new RuleViolationError({ message: "SITE_URL is not configured." });
    }

    const state = this.stateSigner.verify(token);
    if (!(await this.claimCache.claimState(state.jti, state.secondsUntilExpiry()))) {
      throw new RuleViolationError({
        message: "This GitHub manifest registration link has already been used. Please try again."
      });
    }

    const { scope, name } = state;
    let actor: TActorContext;
    let manifest: TConvertedGitHubAppManifest;
    try {
      actor = await this.authorizeRegistration(state, sessionActorFor);
      if (!(await this.claimCache.claimName(scope, name))) throw GitHubApp.nameBeingRegisteredError(name, scope);
      manifest = await this.exchangeCode(state, code).catch(async (error: unknown) => {
        await this.releaseName(state);
        throw error;
      });
    } catch (error) {
      await this.claimCache.releaseState(state.jti).catch(() => {});
      throw error;
    }

    // GitHub has handed out the credentials and the code can't be reused, so from here the link stays spent.
    let created: GitHubApp;
    try {
      created = await this.storeApp(state, manifest);
    } finally {
      await this.releaseName(state);
    }

    const redirect = new URL(`${siteUrl}/organizations/${scope.orgId}/app-connections/github/manifest/callback`);
    redirect.searchParams.set("gitHubAppId", created.id);
    redirect.searchParams.set("slug", created.slug);
    redirect.searchParams.set("installState", state.installState);
    redirect.searchParams.set("instanceType", state.instanceType);
    if (state.githubHost) redirect.searchParams.set("host", state.githubHost);

    return { redirectUrl: redirect.toString(), gitHubApp: created.summary(0), actor };
  }

  // The callback has no session, so the user is read again and checked as they are now.
  private async authorizeRegistration(
    state: GitHubManifestState,
    sessionActorFor: THandleGitHubManifestCallbackDTO["sessionActorFor"]
  ) {
    const user = state.userId ? await this.userService.findUser(state.userId) : null;
    if (!user) throw new RuleViolationError({ message: "Invalid actor provided", name: "Get permission" });

    const actor = await sessionActorFor(
      {
        type: ActorType.USER,
        id: user.id,
        username: user.username,
        email: user.email,
        authMethod: state.authMethod,
        isSuperAdmin: user.isServerAdmin
      },
      state.scope.orgId
    );
    await this.connectionPermissions.assertInScope("Create", state.scope, actor);
    await this.assertNameFree(state.name, state.scope);
    this.providers.assertGitHubHostAllowed(state.githubHost);
    return actor;
  }

  private exchangeCode(state: GitHubManifestState, code: string) {
    return this.providers.convertGitHubAppManifest({
      code,
      host: state.githubHost || null,
      instanceType: state.instanceType,
      gatewayId: state.gatewayId,
      gatewayPoolId: state.gatewayPoolId,
      orgId: state.scope.orgId,
      projectId: state.scope.projectId
    });
  }

  private async storeApp(state: GitHubManifestState, manifest: TConvertedGitHubAppManifest) {
    const { scope, name } = state;
    const [encryptedClientSecret, encryptedPrivateKey] = await encryptTexts(this.kmsDataKeyService, scope, [
      manifest.clientSecret,
      manifest.privateKey
    ]);
    const app = GitHubApp.create({
      scope,
      name,
      instanceType: state.instanceType,
      githubOrg: state.githubOrg,
      host: state.githubHost,
      registered: manifest,
      encryptedClientSecret,
      encryptedPrivateKey
    });

    let inserted: GitHubApp | null;
    try {
      inserted = await this.stores.gitHubAppStore.insertIfNameFree(app);
    } catch (err) {
      GitHubAppsService.logUnstoredApp(manifest, scope.orgId, err);
      throw err;
    }
    if (!inserted) {
      GitHubAppsService.logUnstoredApp(manifest, scope.orgId);
      throw GitHubApp.nameTakenError(name, scope, manifest.htmlUrl);
    }
    return inserted;
  }

  private async releaseName(state: GitHubManifestState) {
    await this.claimCache.releaseName(state.scope, state.name).catch(() => {});
  }

  private static logUnstoredApp(manifest: TConvertedGitHubAppManifest, orgId: string, err?: unknown) {
    logger.error(
      { err, orgId, appId: manifest.id, slug: manifest.slug },
      `Failed to store GitHub App after manifest conversion; the app must be deleted manually on GitHub [orgId=${orgId}] [appId=${manifest.id}] [slug=${manifest.slug}] [url=${manifest.htmlUrl}]`
    );
  }
}
