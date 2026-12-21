import { ExternalSystemError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

import { GitHubApp, TInstanceGitHubApp } from "../../models/github-app";
import {
  TCipherPairSource,
  TGitHubAppCredentialsSource,
  TGitHubAppStore,
  TResolvedGitHubAppCredentials
} from "../dependencies";
import { decryptTexts } from "../helpers/connection-cipher";

export type TGitHubAppCredentialsService = TGitHubAppCredentialsSource & {
  // Decrypts an app already loaded, so a deleted app's installations can still be removed.
  credentialsOf(app: GitHubApp): Promise<TResolvedGitHubAppCredentials>;
  // The instance's app as the list shows it, or null unless both its id and slug are set.
  findInstanceApp(): Promise<TInstanceGitHubApp | null>;
};

export class GitHubAppCredentialsService implements TGitHubAppCredentialsService {
  constructor(
    private readonly gitHubAppStore: Pick<TGitHubAppStore, "findById">,
    private readonly cipherPairSource: TCipherPairSource,
    private readonly instanceConfigService: Pick<TInstanceConfigService, "getOverridableEnv">
  ) {}

  async resolveCredentials({
    gitHubAppId,
    orgId,
    projectId
  }: {
    gitHubAppId?: string | null;
    orgId: string;
    projectId?: string | null;
  }): Promise<TResolvedGitHubAppCredentials> {
    if (gitHubAppId) {
      const app = await this.gitHubAppStore.findById(gitHubAppId, orgId);
      if (!app) throw GitHubApp.notUsableError(gitHubAppId, projectId);
      app.assertUsableFrom(projectId);
      return this.credentialsOf(app);
    }

    const {
      INF_APP_CONNECTION_GITHUB_APP_ID,
      INF_APP_CONNECTION_GITHUB_APP_SLUG,
      INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID,
      INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET,
      INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY,
      INF_APP_CONNECTION_GITHUB_APP_HOST
    } = await this.instanceConfigService.getOverridableEnv();

    if (
      !INF_APP_CONNECTION_GITHUB_APP_ID ||
      !INF_APP_CONNECTION_GITHUB_APP_SLUG ||
      !INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID ||
      !INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET ||
      !INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY
    ) {
      const missingEnvVars = Object.entries({
        INF_APP_CONNECTION_GITHUB_APP_ID,
        INF_APP_CONNECTION_GITHUB_APP_SLUG,
        INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID,
        INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET,
        INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY
      })
        .filter(([, value]) => !value)
        .map(([key]) => key);

      throw new ExternalSystemError({
        message: `GitHub App environment variables have not been configured. Missing: ${missingEnvVars.join(", ")}`
      });
    }

    // The shared app is bound to its server-configured host (github.com by default), which prevents redirecting
    // the OAuth exchange to another host.
    return {
      appId: INF_APP_CONNECTION_GITHUB_APP_ID,
      slug: INF_APP_CONNECTION_GITHUB_APP_SLUG,
      clientId: INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID,
      clientSecret: INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET,
      privateKey: INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY,
      host: INF_APP_CONNECTION_GITHUB_APP_HOST ?? null,
      instanceType: null
    };
  }

  async findInstanceApp(): Promise<TInstanceGitHubApp | null> {
    const {
      INF_APP_CONNECTION_GITHUB_APP_ID,
      INF_APP_CONNECTION_GITHUB_APP_SLUG,
      INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID,
      INF_APP_CONNECTION_GITHUB_APP_HOST
    } = await this.instanceConfigService.getOverridableEnv();

    if (!INF_APP_CONNECTION_GITHUB_APP_ID || !INF_APP_CONNECTION_GITHUB_APP_SLUG) return null;

    return {
      appId: INF_APP_CONNECTION_GITHUB_APP_ID,
      slug: INF_APP_CONNECTION_GITHUB_APP_SLUG,
      clientId: INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID ?? null,
      host: INF_APP_CONNECTION_GITHUB_APP_HOST ?? null
    };
  }

  async credentialsOf(app: GitHubApp): Promise<TResolvedGitHubAppCredentials> {
    const [clientSecret, privateKey] = await decryptTexts(this.cipherPairSource, app.scope, [
      app.encryptedClientSecret,
      app.encryptedPrivateKey
    ]);

    return {
      appId: app.appId,
      slug: app.slug,
      clientId: app.clientId,
      clientSecret,
      privateKey,
      host: app.host,
      instanceType: app.instanceType
    };
  }
}
