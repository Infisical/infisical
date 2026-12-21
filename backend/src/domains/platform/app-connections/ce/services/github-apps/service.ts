import { OrganizationActionScope } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TGatewayAttachService, TGatewayReadService } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { TUserPrincipal } from "@app/lib/auth/principal";
import { crypto } from "@app/lib/crypto";
import { logger } from "@app/lib/logger";

import { ConnectionScope } from "../../models/connection-scope";
import {
  GitHubApp,
  TConvertedGitHubAppManifest,
  TGitHubAppInstanceType,
  TGitHubAppSummary,
  TStoredGitHubAppSummary
} from "../../models/github-app";
import {
  TAppConnectionsStores,
  TCipherPairSource,
  TConnectionProviderRegistry,
  TGitHubAppCredentialsSource,
  TGitHubManifestClaimCache,
  TResolvedGitHubAppCredentials
} from "../dependencies";
import { encryptTexts } from "../helpers/connection-cipher";
import { orgConnectionCheck, projectConnectionCheck, TConnectionAction } from "../helpers/connection-permissions";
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

export type TGitHubAppManifest = {
  name: string;
  url: string;
  redirect_url: string;
  callback_urls: string[];
  description: string;
  public: boolean;
  request_oauth_on_install: boolean;
  default_permissions: Record<string, string>;
  default_events: string[];
};

export type THandleGitHubManifestCallbackDTO = {
  code: string;
  state: string;
  sessionActorFor: (principal: TUserPrincipal, orgId: string) => Promise<TActorContext>;
};

export type TGitHubAppsConfig = { authSecret: string; siteUrl?: string };

type TManifestStatePayload = {
  jti: string;
  orgId: string;
  projectId: string | null;
  actorId: string;
  actorType: string;
  authMethod: AuthMethod | null;
  username: string | null;
  email: string | null;
  name: string;
  instanceType: TGitHubAppInstanceType;
  githubOrg: string;
  githubHost: string;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  installState: string;
};

type TVerifiedManifestState = TManifestStatePayload & { exp: number };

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

const STATE_TTL = "10m";
const INVALID_STATE_MESSAGE = "Invalid or expired GitHub manifest state. Please try again.";

const notFound = (id: string) =>
  new EntityNotFoundError({ message: `GitHub App with id ${id} not found in this organization.` });

export class GitHubAppsService implements TGitHubAppsService {
  constructor(
    private readonly stores: Pick<TAppConnectionsStores, "gitHubAppStore" | "appConnectionStore">,
    private readonly transactionRunner: TTransactionRunner<TAppConnectionsStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectPermissionService: TProjectPermissionService,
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
      "assertGitHubHostAllowed" | "convertGitHubAppManifest" | "uninstallGitHubAppInstallations"
    >,
    private readonly credentialsSource: TGitHubAppCredentialsSource,
    private readonly claimCache: TGitHubManifestClaimCache,
    private readonly instanceConfigService: Pick<TInstanceConfigService, "getOverridableEnv">,
    private readonly config: TGitHubAppsConfig
  ) {}

  private async assertPermission(
    action: TConnectionAction,
    projectId: string | null | undefined,
    actor: TActorContext
  ) {
    if (projectId) {
      const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
      permission.assert(projectConnectionCheck(action));
      return;
    }

    const permission = await this.orgPermissionService.getOrgPermission({ actor, scope: OrganizationActionScope.Any });
    permission.assert(orgConnectionCheck(action));
  }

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
    await this.assertPermission("Read", projectId, actor);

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

    const {
      INF_APP_CONNECTION_GITHUB_APP_ID,
      INF_APP_CONNECTION_GITHUB_APP_SLUG,
      INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID,
      INF_APP_CONNECTION_GITHUB_APP_HOST
    } = await this.instanceConfigService.getOverridableEnv();

    if (!INF_APP_CONNECTION_GITHUB_APP_ID || !INF_APP_CONNECTION_GITHUB_APP_SLUG) return summaries;

    const instanceApp: TGitHubAppSummary = {
      id: null,
      orgId,
      projectId: null,
      name: INF_APP_CONNECTION_GITHUB_APP_SLUG,
      appId: INF_APP_CONNECTION_GITHUB_APP_ID,
      slug: INF_APP_CONNECTION_GITHUB_APP_SLUG,
      clientId: INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID ?? null,
      owner: null,
      host: INF_APP_CONNECTION_GITHUB_APP_HOST ?? null,
      instanceType: null,
      connectionCount: countByAppId.get(null) ?? 0,
      createdAt: null,
      updatedAt: null
    };
    return [instanceApp, ...summaries];
  }

  async deleteGitHubApp(id: string, actor: TActorContext) {
    const orgId = actor.org.id;
    const app = await this.stores.gitHubAppStore.findById(id, orgId);
    if (!app) throw notFound(id);

    await this.assertPermission("Delete", app.scope.projectId, actor);

    // Resolved before the delete, since the private key is gone afterwards and the installations can't be removed
    // without it. projectId is left out on purpose: this is not a use from a project.
    let credentials: TResolvedGitHubAppCredentials | null = null;
    try {
      credentials = await this.credentialsSource.resolveCredentials({ gitHubAppId: id, orgId });
    } catch {
      // Unreadable credentials only skip the uninstall; the delete below still runs or refuses on its own.
    }

    const deleted = await this.transactionRunner.run(async ({ stores }) => {
      const locked = await stores.gitHubAppStore.lockForUpdate(id, orgId);
      if (!locked) throw notFound(id);

      // Org-wide, since an org app is usable from every project.
      const connectionCounts = await stores.appConnectionStore.countConnectionsPerGitHubApp(orgId);
      locked.assertDeletable(connectionCounts.get(locked.id) ?? 0);

      await stores.gitHubAppStore.delete(locked);
      return locked.summary(0);
    });

    if (credentials) await this.providers.uninstallGitHubAppInstallations(credentials, id);

    return deleted;
  }

  async initiateManifestCreation(dto: TInitiateGitHubManifestDTO, actor: TActorContext) {
    const { name, instanceType, githubOrg, githubHost, installState, projectId, gatewayId, gatewayPoolId } = dto;

    await this.assertPermission("Create", projectId, actor);
    this.providers.assertGitHubHostAllowed(githubHost);
    await this.assertGatewayConfigUsable({ gatewayId, gatewayPoolId }, actor);
    await this.assertNameFree(name, ConnectionScope.of({ orgId: actor.org.id, projectId }));

    const { authSecret, siteUrl } = this.config;
    if (!siteUrl) {
      throw new RuleViolationError({
        message: "SITE_URL is not configured. Please set it in your environment to use GitHub App manifest creation."
      });
    }

    const { principal } = actor;
    const stateToken = crypto.jwt().sign(
      {
        jti: crypto.nativeCrypto.randomUUID(),
        orgId: actor.org.id,
        projectId: projectId ?? null,
        actorId: principal.id,
        actorType: principal.type,
        authMethod: principal.type === ActorType.USER ? principal.authMethod : null,
        username: principal.type === ActorType.USER ? principal.username : null,
        email: principal.type === ActorType.USER ? principal.email : null,
        name,
        instanceType,
        githubOrg: githubOrg ?? "",
        githubHost: githubHost ?? "",
        gatewayId: gatewayId ?? null,
        gatewayPoolId: gatewayPoolId ?? null,
        installState
      } satisfies TManifestStatePayload,
      authSecret,
      { expiresIn: STATE_TTL }
    );

    const manifest: TGitHubAppManifest = {
      name,
      url: siteUrl,
      redirect_url: `${siteUrl}/api/v1/github-apps/manifest/callback`,
      callback_urls: [`${siteUrl}/organization/app-connections/github/oauth/callback`],
      description: "Infisical GitHub App Connection",
      public: false,
      request_oauth_on_install: true,
      default_permissions: {
        metadata: "read",
        secrets: "write",
        environments: "write",
        actions: "read",
        organization_secrets: "write",
        dependabot_secrets: "write",
        organization_dependabot_secrets: "write",
        // GitHub Enterprise Server has no Codespaces, so these permissions do not exist there
        ...(instanceType !== "server" && {
          codespaces_secrets: "write",
          organization_codespaces_secrets: "write"
        })
      },
      default_events: []
    };

    const resolvedHost = githubHost ? `https://${githubHost}` : "https://github.com";
    const githubActionUrl = githubOrg
      ? `${resolvedHost}/organizations/${encodeURIComponent(githubOrg)}/settings/apps/new`
      : `${resolvedHost}/settings/apps/new`;

    return { state: stateToken, manifest, githubActionUrl };
  }

  async handleManifestCallback({ code, state, sessionActorFor }: THandleGitHubManifestCallbackDTO) {
    if (!this.config.siteUrl) {
      throw new RuleViolationError({ message: "SITE_URL is not configured." });
    }

    const payload = this.verifyState(state);
    const ttlSeconds = Math.max(1, payload.exp - Math.floor(Date.now() / 1000));
    if (!(await this.claimCache.claimState(payload.jti, ttlSeconds))) {
      throw new RuleViolationError({
        message: "This GitHub manifest registration link has already been used. Please try again."
      });
    }

    let codeExchanged = false;
    try {
      return await this.registerApp(payload, code, sessionActorFor, () => {
        codeExchanged = true;
      });
    } catch (error) {
      // Once GitHub has handed out the credentials the code can't be reused, so the link stays spent.
      if (!codeExchanged) await this.claimCache.releaseState(payload.jti).catch(() => {});
      throw error;
    }
  }

  private verifyState(state: string): TVerifiedManifestState {
    let payload: Partial<TManifestStatePayload> & { exp?: number };
    try {
      payload = crypto.jwt().verify(state, this.config.authSecret) as typeof payload;
    } catch {
      throw new RuleViolationError({ message: INVALID_STATE_MESSAGE });
    }
    if (!payload.jti || !payload.exp) throw new RuleViolationError({ message: INVALID_STATE_MESSAGE });

    return {
      ...(payload as TManifestStatePayload),
      jti: payload.jti,
      exp: payload.exp,
      projectId: payload.projectId ?? null,
      authMethod: payload.authMethod ?? null,
      email: payload.email ?? null,
      gatewayId: payload.gatewayId ?? null,
      gatewayPoolId: payload.gatewayPoolId ?? null
    };
  }

  private async registerApp(
    payload: TVerifiedManifestState,
    code: string,
    sessionActorFor: THandleGitHubManifestCallbackDTO["sessionActorFor"],
    markCodeExchanged: () => void
  ) {
    const {
      orgId,
      projectId,
      actorId,
      actorType,
      authMethod,
      username,
      email,
      name,
      instanceType,
      githubOrg,
      githubHost,
      gatewayId,
      gatewayPoolId,
      installState
    } = payload;

    if (actorType !== ActorType.USER || !username) {
      throw new RuleViolationError({ message: "Invalid actor provided", name: "Get permission" });
    }

    const actor = await sessionActorFor(
      { type: ActorType.USER, id: actorId, username, email, authMethod, isSuperAdmin: false },
      orgId
    );
    await this.assertPermission("Create", projectId, actor);

    const scope = ConnectionScope.of({ orgId, projectId });
    await this.assertNameFree(name, scope);
    this.providers.assertGitHubHostAllowed(githubHost);

    if (!(await this.claimCache.claimName(scope, name))) throw GitHubApp.nameBeingRegisteredError(name, scope);

    let created: GitHubApp;
    try {
      const manifest = await this.providers.convertGitHubAppManifest({
        code,
        host: githubHost || null,
        instanceType,
        gatewayId,
        gatewayPoolId,
        orgId: scope.orgId,
        projectId: scope.projectId
      });
      markCodeExchanged();

      const [encryptedClientSecret, encryptedPrivateKey] = await encryptTexts(this.kmsDataKeyService, scope, [
        manifest.clientSecret,
        manifest.privateKey
      ]);
      const app = GitHubApp.create({
        scope,
        name,
        instanceType,
        githubOrg,
        host: githubHost,
        manifest,
        encryptedClientSecret,
        encryptedPrivateKey
      });

      let inserted: GitHubApp | null;
      try {
        inserted = await this.stores.gitHubAppStore.insertIfNameFree(app);
      } catch (err) {
        GitHubAppsService.logUnstoredApp(manifest, orgId, err);
        throw err;
      }
      if (!inserted) {
        GitHubAppsService.logUnstoredApp(manifest, orgId);
        throw GitHubApp.nameTakenError(name, scope, manifest.htmlUrl);
      }
      created = inserted;
    } finally {
      await this.claimCache.releaseName(scope, name).catch(() => {});
    }

    const redirect = new URL(`${this.config.siteUrl}/organizations/${orgId}/app-connections/github/manifest/callback`);
    redirect.searchParams.set("gitHubAppId", created.id);
    redirect.searchParams.set("slug", created.slug);
    redirect.searchParams.set("installState", installState);
    redirect.searchParams.set("instanceType", instanceType);
    if (githubHost) redirect.searchParams.set("host", githubHost);

    return { redirectUrl: redirect.toString(), gitHubApp: created.summary(0), actor };
  }

  private static logUnstoredApp(manifest: TConvertedGitHubAppManifest, orgId: string, err?: unknown) {
    logger.error(
      { err, orgId, appId: manifest.id, slug: manifest.slug },
      `Failed to store GitHub App after manifest conversion; the app must be deleted manually on GitHub [orgId=${orgId}] [appId=${manifest.id}] [slug=${manifest.slug}] [url=${manifest.htmlUrl}]`
    );
  }
}
