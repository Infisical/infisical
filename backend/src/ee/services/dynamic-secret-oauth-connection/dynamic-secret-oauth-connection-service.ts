import { Knex } from "knex";

import { TDynamicSecretOauthConnections, TDynamicSecrets } from "@app/db/schemas";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ProjectPermissionDynamicSecretActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import {
  buildAuthorizeUrl,
  generatePkce,
  generateState,
  isSameState,
  MAX_ERROR_CODE_LENGTH,
  MAX_ERROR_DESCRIPTION_LENGTH,
  normalizeProviderText
} from "@app/ee/services/agent-vault-oauth/agent-vault-oauth-token-fns";
import { TDynamicSecretDALFactory } from "@app/ee/services/dynamic-secret/dynamic-secret-dal";
import { DynamicSecretStatus } from "@app/ee/services/dynamic-secret/dynamic-secret-types";
import { DynamicSecretProviders, OAuth2GrantType } from "@app/ee/services/dynamic-secret/providers/models";
import {
  exchangeOAuth2AuthorizationCode,
  parseOAuth2Inputs,
  revokeOAuth2Token
} from "@app/ee/services/dynamic-secret/providers/oauth2";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";

import { TDynamicSecretOAuthConnectionDALFactory } from "./dynamic-secret-oauth-connection-dal";
import {
  DYNAMIC_SECRET_OAUTH_CALLBACK_PATH,
  DynamicSecretOAuthConnectionStatus,
  OAUTH_CONNECTION_REQUIRED_ERROR_NAME,
  TCompleteOAuthAuthorizationDTO,
  TDeleteDynamicSecretOAuthConnectionDTO,
  TDynamicSecretLocationDTO,
  TDynamicSecretOAuthConnectionOwner,
  TDynamicSecretOAuthConnectionSecrets,
  TGetDynamicSecretOAuthConnectionDTO,
  TIssuedUserAccessToken,
  TIssueUserAccessTokenDTO,
  TListDynamicSecretOAuthConnectionsDTO,
  TPendingOAuthAuthorization,
  TStartOAuthAuthorizationDTO,
  USER_REAUTHORIZATION_REQUIRED_ERROR_NAME
} from "./dynamic-secret-oauth-connection-types";

const AUTHORIZATION_TTL_SECONDS = 10 * 60;
// Must outlast the 30s token request, or a second refresh could start while the first is still in flight.
const REFRESH_LOCK_DURATION_MS = 60_000;
// Waits up to ~35s for a refresh another request is running, then uses the tokens it stored.
const REFRESH_LOCK_SETTINGS = { retryCount: 70, retryDelay: 500 };
const SCOPES_CHANGED_REASON = "The scopes of this dynamic secret changed after the account was connected.";
const REVOKE_BATCH_SIZE = 10;

type TDynamicSecretOAuthConnectionServiceFactoryDep = {
  dynamicSecretOAuthConnectionDAL: TDynamicSecretOAuthConnectionDALFactory;
  dynamicSecretDAL: Pick<TDynamicSecretDALFactory, "findOne">;
  folderDAL: Pick<TSecretFolderDALFactory, "findBySecretPath" | "findSecretPathByFolderIds">;
  projectDAL: Pick<TProjectDALFactory, "findProjectBySlug">;
  secretsPermissionService: Pick<TSecretsPermissionService, "getSecretsPermission">;
  licenseService: Pick<TLicenseService, "getPlan">;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock" | "setItemWithExpiry" | "getItemPrimary" | "deleteItem">;
};

export type TDynamicSecretOAuthConnectionServiceFactory = ReturnType<typeof dynamicSecretOAuthConnectionServiceFactory>;

const ownerOf = (
  connection: Pick<TDynamicSecretOauthConnections, "userId" | "identityId">
): TDynamicSecretOAuthConnectionOwner =>
  connection.userId
    ? { type: ActorType.USER, id: connection.userId }
    : { type: ActorType.IDENTITY, id: connection.identityId as string };

const scopeSet = (scope?: string | null) => new Set((scope ?? "").split(/\s+/).filter(Boolean));

// Scope order carries no meaning (RFC 6749 section 3.3), so reordering them must not ask users to connect again
const isScopeCurrent = (connection: Pick<TDynamicSecretOauthConnections, "grantedScope">, scope?: string) => {
  const granted = scopeSet(connection.grantedScope);
  const requested = scopeSet(scope);
  return granted.size === requested.size && [...requested].every((token) => granted.has(token));
};

export const dynamicSecretOAuthConnectionServiceFactory = ({
  dynamicSecretOAuthConnectionDAL,
  dynamicSecretDAL,
  folderDAL,
  projectDAL,
  secretsPermissionService,
  licenseService,
  kmsDataKeyService,
  keyStore
}: TDynamicSecretOAuthConnectionServiceFactoryDep) => {
  const $getCipherPair = (projectId: string) =>
    kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });

  const $decryptSecrets = (
    decryptor: Awaited<ReturnType<typeof $getCipherPair>>["decryptor"],
    connection: Pick<TDynamicSecretOauthConnections, "encryptedCredentials">
  ) =>
    JSON.parse(
      decryptor({ cipherTextBlob: connection.encryptedCredentials }).toString()
    ) as TDynamicSecretOAuthConnectionSecrets;

  const $encryptSecrets = (
    encryptor: Awaited<ReturnType<typeof $getCipherPair>>["encryptor"],
    secrets: TDynamicSecretOAuthConnectionSecrets
  ) => encryptor({ plainText: Buffer.from(JSON.stringify(secrets)) }).cipherTextBlob;

  const $beingDeleted = (dynamicSecret: Pick<TDynamicSecrets, "name">) =>
    new BadRequestError({
      message: `Dynamic secret '${dynamicSecret.name}' is being deleted, so it can't issue tokens anymore.`
    });

  // Every write of new tokens goes through here, so none can land after the dynamic secret is marked Deleting and
  // escape the revoke that runs when it is deleted.
  const $storeUnlessDeleting = <T>(
    dynamicSecret: Pick<TDynamicSecrets, "id" | "name">,
    store: (tx: Knex) => Promise<T>
  ) =>
    dynamicSecretOAuthConnectionDAL.transaction(async (tx) => {
      if (await dynamicSecretOAuthConnectionDAL.isDynamicSecretDeletingForShare(dynamicSecret.id, tx)) {
        throw $beingDeleted(dynamicSecret);
      }
      return store(tx);
    });

  // Refresh, reconnect and delete all write a user's tokens, so they take one lock per user and dynamic secret. It
  // is keyed by owner rather than row id because a first connect has no row yet.
  const $lockConnection = (dynamicSecretId: string, owner: TDynamicSecretOAuthConnectionOwner) =>
    keyStore.acquireLock(
      [KeyStorePrefixes.DynamicSecretOAuthConnectionLock(dynamicSecretId, owner.type, owner.id)],
      REFRESH_LOCK_DURATION_MS,
      REFRESH_LOCK_SETTINGS
    );

  // Best effort: the tokens leave Infisical either way, and a provider without RFC 7009 support must not leave an
  // admin unable to remove a connection. The access token is revoked too, for servers that don't end it with the
  // refresh token.
  const $revokeTokens = async (
    providerInputs: Awaited<ReturnType<typeof parseOAuth2Inputs>>,
    secrets: TDynamicSecretOAuthConnectionSecrets,
    connectionId: string
  ) => {
    const revoke = async (token: string, tokenTypeHint: "access_token" | "refresh_token") => {
      try {
        await revokeOAuth2Token(providerInputs, token, tokenTypeHint);
        return true;
      } catch (error) {
        logger.warn(
          `Failed to revoke ${tokenTypeHint} of dynamic secret OAuth connection [connectionId=${connectionId}]: ${(error as Error)?.message}`
        );
        return false;
      }
    };
    const isRefreshTokenRevoked = await revoke(secrets.refreshToken, "refresh_token");
    const isAccessTokenRevoked = await revoke(secrets.accessToken, "access_token");
    return { isRefreshTokenRevoked, isAccessTokenRevoked };
  };

  const $parseUserTokenInputs = async (
    dynamicSecret: { name: string; type: string; encryptedInput: Buffer },
    decryptor: Awaited<ReturnType<typeof $getCipherPair>>["decryptor"]
  ) => {
    const notForUsers = new BadRequestError({
      message: `Dynamic secret '${dynamicSecret.name}' doesn't issue tokens for users. Only an OAuth 2.0 dynamic secret that uses the authorization code grant does.`
    });
    if (dynamicSecret.type !== DynamicSecretProviders.OAuth2) throw notForUsers;

    const providerInputs = await parseOAuth2Inputs(
      JSON.parse(decryptor({ cipherTextBlob: dynamicSecret.encryptedInput }).toString()) as unknown
    );
    if (providerInputs.grantType !== OAuth2GrantType.AuthorizationCode) throw notForUsers;
    return providerInputs;
  };

  const $resolveDynamicSecret = async (
    { projectSlug, environmentSlug, path, name, actor }: TDynamicSecretLocationDTO,
    // any one of them is enough; a refusal names the first
    actions: [ProjectPermissionDynamicSecretActions, ...ProjectPermissionDynamicSecretActions[]]
  ) => {
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: project.id });

    const folder = await folderDAL.findBySecretPath(project.id, environmentSlug, path);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${path}' in environment with slug '${environmentSlug}' not found`
      });

    const dynamicSecret = await dynamicSecretDAL.findOne({ name, folderId: folder.id });
    if (!dynamicSecret)
      throw new NotFoundError({
        message: `Dynamic secret with name '${name}' in folder with path '${path}' not found`
      });

    const permissionFields = { environment: environmentSlug, secretPath: path, metadata: dynamicSecret.metadata };
    const can = (action: ProjectPermissionDynamicSecretActions) =>
      permission.can({ action, subject: ProjectPermissionSub.DynamicSecrets, fields: permissionFields });
    if (!actions.some(can)) {
      permission.assert({ action: actions[0], subject: ProjectPermissionSub.DynamicSecrets, fields: permissionFields });
    }

    const cipherPair = await $getCipherPair(project.id);
    const providerInputs = await $parseUserTokenInputs(dynamicSecret, cipherPair.decryptor);

    return {
      projectId: project.id,
      dynamicSecret,
      providerInputs,
      ...cipherPair,
      environment: environmentSlug,
      secretPath: path,
      can
    };
  };

  // Those who manage user credentials act on every user's connection; anyone else who can lease, only on their own.
  const $resolveConnectionScope = async (location: TDynamicSecretLocationDTO) => {
    const resolved = await $resolveDynamicSecret(location, [
      ProjectPermissionDynamicSecretActions.ManageUserCredentials,
      ProjectPermissionDynamicSecretActions.Lease
    ]);
    if (resolved.can(ProjectPermissionDynamicSecretActions.ManageUserCredentials)) {
      return { ...resolved, onlyOwner: undefined };
    }

    const { principal } = location.actor;
    if (principal.type !== ActorType.USER && principal.type !== ActorType.IDENTITY) {
      throw new ForbiddenRequestError({ message: "Only users and machine identities can have their own connection." });
    }
    const onlyOwner: TDynamicSecretOAuthConnectionOwner = { type: principal.type, id: principal.id };
    return { ...resolved, onlyOwner };
  };

  const $assertUser = (actor: TDynamicSecretLocationDTO["actor"]): TDynamicSecretOAuthConnectionOwner => {
    if (actor.principal.type !== ActorType.USER) {
      throw new BadRequestError({
        message:
          "Only users can connect an account to a dynamic secret, because the consent screen needs a person signed in to Infisical."
      });
    }
    return { type: ActorType.USER, id: actor.principal.id };
  };

  const startAuthorization = async (dto: TStartOAuthAuthorizationDTO) => {
    const owner = $assertUser(dto.actor);
    const { dynamicSecret, providerInputs, projectId, encryptor } = await $resolveDynamicSecret(dto, [
      ProjectPermissionDynamicSecretActions.Lease
    ]);
    if (dynamicSecret.status === DynamicSecretStatus.Deleting) throw $beingDeleted(dynamicSecret);

    const plan = await licenseService.getPlan(dto.actor.org.id);
    if (!plan?.has(PlanFeature.DynamicSecret)) {
      throw new BadRequestError({
        message: "Failed to connect your account due to plan restriction. Upgrade your plan to use dynamic secrets."
      });
    }

    const { SITE_URL } = getConfig();
    if (!SITE_URL) {
      throw new BadRequestError({
        message:
          "Connecting an account needs this Infisical instance's SITE_URL to be set, since it is the redirect URI. Ask your administrator to set it."
      });
    }
    const redirectUri = `${SITE_URL}${DYNAMIC_SECRET_OAUTH_CALLBACK_PATH}`;

    const id = crypto.nativeCrypto.randomUUID();
    const { codeVerifier, codeChallenge } = generatePkce();
    const state = generateState(id);

    const record: TPendingOAuthAuthorization = {
      state,
      dynamicSecretId: dynamicSecret.id,
      projectId,
      owner,
      scope: providerInputs.scope ?? null,
      redirectUri,
      encryptedCodeVerifier: encryptor({ plainText: Buffer.from(codeVerifier) }).cipherTextBlob.toString("base64"),
      tokenUrl: providerInputs.tokenUrl,
      clientId: providerInputs.clientId,
      revocationUrl: providerInputs.revocationUrl
    };
    await keyStore.setItemWithExpiry(
      KeyStorePrefixes.DynamicSecretOAuthAuthorization(id),
      AUTHORIZATION_TTL_SECONDS,
      JSON.stringify(record)
    );

    return {
      authorizationUrl: buildAuthorizeUrl({
        authorizationEndpoint: providerInputs.authorizationUrl,
        clientId: providerInputs.clientId,
        redirectUri,
        codeChallenge,
        state,
        resource: null,
        scopes: providerInputs.scope ? providerInputs.scope.split(" ") : []
      })
    };
  };

  const completeAuthorization = async ({
    actor,
    state,
    code,
    error,
    errorDescription
  }: TCompleteOAuthAuthorizationDTO) => {
    const owner = $assertUser(actor);
    const [authorizationId] = state.split(".");
    const notFound = new NotFoundError({
      message:
        "This connection attempt was not found. It may have expired or was already used. Start connecting again from the dynamic secret."
    });
    if (!authorizationId) throw notFound;

    const key = KeyStorePrefixes.DynamicSecretOAuthAuthorization(authorizationId);
    const raw = await keyStore.getItemPrimary(key);
    if (!raw) throw notFound;
    const record = JSON.parse(raw) as TPendingOAuthAuthorization;

    // Only the user who started it can finish it, so a consent link sent to someone else can't store that person's
    // account under the sender's connection.
    if (record.owner.type !== owner.type || record.owner.id !== owner.id || !isSameState(record.state, state)) {
      throw notFound;
    }

    // Single use: only the request whose delete removed the record goes on to redeem the code.
    if ((await keyStore.deleteItem(key)) === 0) throw notFound;

    if (error) {
      const description = normalizeProviderText(errorDescription, MAX_ERROR_DESCRIPTION_LENGTH);
      throw new BadRequestError({
        message: `The provider didn't grant access (${normalizeProviderText(error, MAX_ERROR_CODE_LENGTH)}${description ? `: ${description}` : ""}). Start connecting again to retry.`
      });
    }
    if (!code) {
      throw new BadRequestError({
        message: "The provider's response had no authorization code. Start connecting again to retry."
      });
    }

    const dynamicSecret = await dynamicSecretDAL.findOne({ id: record.dynamicSecretId });
    if (!dynamicSecret) {
      throw new NotFoundError({
        message: "The dynamic secret this connection was started for no longer exists."
      });
    }
    if (dynamicSecret.status === DynamicSecretStatus.Deleting) throw $beingDeleted(dynamicSecret);

    // The folder may have been renamed or moved since the connection started, so check where the secret is now.
    const [location] = await folderDAL.findSecretPathByFolderIds(record.projectId, [dynamicSecret.folderId]);
    if (!location) {
      throw new NotFoundError({
        message: "The dynamic secret this connection was started for no longer exists."
      });
    }
    const { environmentSlug: environment, path: secretPath } = location;

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: record.projectId });
    permission.assert({
      action: ProjectPermissionDynamicSecretActions.Lease,
      subject: ProjectPermissionSub.DynamicSecrets,
      fields: { environment, secretPath, metadata: dynamicSecret.metadata }
    });

    const { encryptor, decryptor } = await $getCipherPair(record.projectId);
    const providerInputs = await $parseUserTokenInputs(dynamicSecret, decryptor);
    // The edit lock only applies once a user is connected, so a first connect could otherwise send its code and the
    // client secret to a token URL changed while the user was on the consent screen, or store tokens that a changed
    // revocation URL would later receive.
    if (
      providerInputs.tokenUrl !== record.tokenUrl ||
      providerInputs.clientId !== record.clientId ||
      providerInputs.revocationUrl !== record.revocationUrl
    ) {
      throw new BadRequestError({
        message: `The token URL, client ID or revocation URL of dynamic secret '${dynamicSecret.name}' changed while you were signing in. Start connecting again.`
      });
    }
    const codeVerifier = decryptor({ cipherTextBlob: Buffer.from(record.encryptedCodeVerifier, "base64") }).toString();

    const tokens = await exchangeOAuth2AuthorizationCode(providerInputs, {
      code,
      codeVerifier,
      redirectUri: record.redirectUri
    });

    const lock = await $lockConnection(dynamicSecret.id, owner);
    let connection: TDynamicSecretOauthConnections;
    try {
      connection = await $storeUnlessDeleting(dynamicSecret, (tx) =>
        dynamicSecretOAuthConnectionDAL.upsertForOwner(
          {
            dynamicSecretId: dynamicSecret.id,
            owner,
            grantedScope: record.scope,
            accessTokenExpiresAt: tokens.expiresAt === null ? null : new Date(tokens.expiresAt),
            encryptedCredentials: $encryptSecrets(encryptor, {
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
              tokenType: tokens.tokenType,
              scope: tokens.scope
            })
          },
          tx
        )
      );
    } finally {
      await lock.release().catch(() => {});
    }

    return {
      connection,
      isReconnected: connection.version > 1,
      dynamicSecret,
      projectId: record.projectId,
      environment,
      secretPath
    };
  };

  const $withDerivedStatus = <T extends TDynamicSecretOauthConnections>(connection: T, scope?: string): T => {
    if (connection.status !== DynamicSecretOAuthConnectionStatus.Active || isScopeCurrent(connection, scope)) {
      return connection;
    }
    return {
      ...connection,
      status: DynamicSecretOAuthConnectionStatus.ReauthorizationRequired,
      statusDetails: SCOPES_CHANGED_REASON
    };
  };

  const listConnections = async ({ search, offset, limit, ...location }: TListDynamicSecretOAuthConnectionsDTO) => {
    const { dynamicSecret, providerInputs, projectId, environment, secretPath, onlyOwner } =
      await $resolveConnectionScope(location);

    const { connections, totalCount } = await dynamicSecretOAuthConnectionDAL.listWithOwners(dynamicSecret.id, {
      search,
      offset,
      limit,
      owner: onlyOwner
    });

    return {
      connections: connections.map((connection) => $withDerivedStatus(connection, providerInputs.scope)),
      totalCount,
      dynamicSecret,
      projectId,
      environment,
      secretPath
    };
  };

  const $findConnectionOrThrow = async (
    dynamicSecret: { id: string; name: string },
    connectionId: string,
    onlyOwner?: TDynamicSecretOAuthConnectionOwner
  ) => {
    const connection = await dynamicSecretOAuthConnectionDAL.findOne({
      id: connectionId,
      dynamicSecretId: dynamicSecret.id,
      ...(onlyOwner && (onlyOwner.type === ActorType.USER ? { userId: onlyOwner.id } : { identityId: onlyOwner.id }))
    });
    if (!connection) {
      throw new NotFoundError({
        message: `Connection with ID '${connectionId}' not found on dynamic secret '${dynamicSecret.name}'`
      });
    }
    return connection;
  };

  const getConnection = async ({ connectionId, ...location }: TGetDynamicSecretOAuthConnectionDTO) => {
    const { dynamicSecret, providerInputs, projectId, environment, secretPath, onlyOwner } =
      await $resolveConnectionScope(location);
    const connection = await $findConnectionOrThrow(dynamicSecret, connectionId, onlyOwner);
    return {
      connection: $withDerivedStatus(connection, providerInputs.scope),
      dynamicSecret,
      projectId,
      environment,
      secretPath
    };
  };

  const deleteConnection = async ({ connectionId, ...location }: TDeleteDynamicSecretOAuthConnectionDTO) => {
    const { dynamicSecret, providerInputs, decryptor, projectId, environment, secretPath, onlyOwner } =
      await $resolveConnectionScope(location);
    const found = await $findConnectionOrThrow(dynamicSecret, connectionId, onlyOwner);
    const owner = ownerOf(found);

    let lock: Awaited<ReturnType<typeof $lockConnection>>;
    try {
      lock = await $lockConnection(dynamicSecret.id, owner);
    } catch {
      throw new BadRequestError({
        message: "Infisical is refreshing this user's tokens. Try again in a few seconds."
      });
    }

    try {
      // Read again under the lock: a refresh or reconnect may have replaced the tokens since the first read.
      const connection = await dynamicSecretOAuthConnectionDAL.findByOwner(dynamicSecret.id, owner);
      if (!connection) {
        throw new NotFoundError({
          message: `Connection with ID '${connectionId}' not found on dynamic secret '${dynamicSecret.name}'`
        });
      }

      const { isRefreshTokenRevoked, isAccessTokenRevoked } = await $revokeTokens(
        providerInputs,
        $decryptSecrets(decryptor, connection),
        connection.id
      );

      // The ended leases' scheduled revocation jobs stay queued and do nothing once they find no lease.
      const endedLeaseIds = await dynamicSecretOAuthConnectionDAL.transaction(async (tx) => {
        const leaseIds = await dynamicSecretOAuthConnectionDAL.deleteLeasesForConnection(
          { dynamicSecretId: dynamicSecret.id, connectionId: connection.id },
          tx
        );
        await dynamicSecretOAuthConnectionDAL.deleteById(connection.id, tx);
        return leaseIds;
      });

      return {
        connection,
        isRefreshTokenRevoked,
        isAccessTokenRevoked,
        endedLeaseCount: endedLeaseIds.length,
        dynamicSecret,
        projectId,
        environment,
        secretPath
      };
    } finally {
      await lock.release().catch(() => {});
    }
  };

  // Revokes every user's tokens at the provider before the dynamic secret is deleted, since the rows then cascade
  // away and nothing could revoke them later. The caller marks the dynamic secret Deleting first, so no connect or
  // refresh can store newer tokens after this reads them. Network calls only; the caller deletes the rows.
  const revokeConnectionsOfDynamicSecret = async ({
    dynamicSecret,
    projectId
  }: {
    dynamicSecret: Pick<TDynamicSecrets, "id" | "name" | "type" | "encryptedInput">;
    projectId: string;
  }) => {
    const connections = await dynamicSecretOAuthConnectionDAL.findAllForDynamicSecret(dynamicSecret.id);
    if (!connections.length) return;

    const { decryptor } = await $getCipherPair(projectId);
    const providerInputs = await $parseUserTokenInputs(dynamicSecret, decryptor);

    for (const batch of chunkArray(connections, REVOKE_BATCH_SIZE)) {
      // eslint-disable-next-line no-await-in-loop -- one batch at a time bounds the requests sent to the provider
      await Promise.all(
        batch.map((connection) => $revokeTokens(providerInputs, $decryptSecrets(decryptor, connection), connection.id))
      );
    }
  };

  const issueAccessToken = async ({
    dynamicSecret,
    projectId,
    owner,
    scope,
    leaseEndsAt,
    refresh
  }: TIssueUserAccessTokenDTO): Promise<TIssuedUserAccessToken> => {
    if (!owner || (owner.type !== ActorType.USER && owner.type !== ActorType.IDENTITY)) {
      throw new BadRequestError({
        message: `Only users can lease from dynamic secret '${dynamicSecret.name}', because each lease returns a token that acts as the user who connected.`
      });
    }
    const connectionOwner = owner as TDynamicSecretOAuthConnectionOwner;
    const { encryptor, decryptor } = await $getCipherPair(projectId);

    // The reason also goes alone in `details`, so the UI can show it under its own title and instruction.
    const reauthorizationRequired = (reason?: string | null) =>
      new BadRequestError({
        name: USER_REAUTHORIZATION_REQUIRED_ERROR_NAME,
        message: `Your connection to dynamic secret '${dynamicSecret.name}' needs to be renewed.${reason ? ` ${reason}` : ""} Connect your account again from the dynamic secret in Infisical, then create the lease.`,
        details: reason ? { reason } : undefined
      });

    const load = async () => {
      const connection = await dynamicSecretOAuthConnectionDAL.findByOwner(dynamicSecret.id, connectionOwner);
      if (!connection) {
        if (connectionOwner.type === ActorType.IDENTITY) {
          throw new BadRequestError({
            message: `Machine identities can't connect an account to dynamic secret '${dynamicSecret.name}' yet. Only users can lease from an OAuth 2.0 dynamic secret that uses the authorization code grant.`
          });
        }
        throw new BadRequestError({
          name: OAUTH_CONNECTION_REQUIRED_ERROR_NAME,
          message: `You haven't connected your account to dynamic secret '${dynamicSecret.name}' yet. Open the dynamic secret in Infisical and generate a lease to connect it, then try again.`
        });
      }
      if (connection.status === DynamicSecretOAuthConnectionStatus.ReauthorizationRequired) {
        throw reauthorizationRequired(connection.statusDetails);
      }
      if (!isScopeCurrent(connection, scope)) throw reauthorizationRequired(SCOPES_CHANGED_REASON);
      return connection;
    };

    const coversLease = (connection: TDynamicSecretOauthConnections) =>
      Boolean(connection.accessTokenExpiresAt && connection.accessTokenExpiresAt.getTime() >= leaseEndsAt);

    const toIssued = (
      connection: TDynamicSecretOauthConnections,
      secrets: TDynamicSecretOAuthConnectionSecrets,
      requestedAt = Date.now()
    ): TIssuedUserAccessToken => ({
      connectionId: connection.id,
      accessToken: secrets.accessToken,
      tokenType: secrets.tokenType,
      scope: secrets.scope,
      requestedAt,
      expiresAt: connection.accessTokenExpiresAt?.getTime() ?? null
    });

    const issueStoredOrThrow = async (retryMessage: string) => {
      const connection = await load();
      if (coversLease(connection)) return toIssued(connection, $decryptSecrets(decryptor, connection));
      throw new BadRequestError({ message: retryMessage });
    };

    let current = await load();
    if (coversLease(current)) return toIssued(current, $decryptSecrets(decryptor, current));

    let lock: Awaited<ReturnType<TKeyStoreFactory["acquireLock"]>>;
    try {
      lock = await $lockConnection(dynamicSecret.id, connectionOwner);
    } catch {
      return issueStoredOrThrow("Infisical is still refreshing your access token. Try again in a few seconds.");
    }

    try {
      current = await load();
      if (coversLease(current)) return toIssued(current, $decryptSecrets(decryptor, current));

      const secrets = $decryptSecrets(decryptor, current);
      const result = await refresh(secrets.refreshToken);
      const replacedDuringRefresh = "Your connection was renewed while Infisical was refreshing it. Try again.";

      if (result.status === "rejected") {
        const marked = await dynamicSecretOAuthConnectionDAL.updateIfVersion(current.id, current.version, {
          status: DynamicSecretOAuthConnectionStatus.ReauthorizationRequired,
          statusDetails: result.reason
        });
        // the user reconnected while this refresh was in flight, and the new tokens stand
        if (!marked) return await issueStoredOrThrow(replacedDuringRefresh);
        throw reauthorizationRequired(result.reason);
      }

      const nextSecrets: TDynamicSecretOAuthConnectionSecrets = {
        accessToken: result.accessToken,
        // RFC 6749 section 6: a server that issues no new refresh token keeps the old one valid
        refreshToken: result.refreshToken ?? secrets.refreshToken,
        tokenType: result.tokenType ?? secrets.tokenType,
        scope: result.scope ?? secrets.scope
      };

      let updated: TDynamicSecretOauthConnections | undefined;
      try {
        const { id, version } = current;
        updated = await $storeUnlessDeleting(dynamicSecret, (tx) =>
          dynamicSecretOAuthConnectionDAL.updateIfVersion(
            id,
            version,
            {
              encryptedCredentials: $encryptSecrets(encryptor, nextSecrets),
              accessTokenExpiresAt: result.expiresAt === null ? null : new Date(result.expiresAt),
              lastRefreshedAt: new Date(),
              status: DynamicSecretOAuthConnectionStatus.Active,
              statusDetails: null
            },
            tx
          )
        );
      } catch (error) {
        if (error instanceof BadRequestError) throw error;
        logger.error(
          error,
          `Failed to store refreshed dynamic secret OAuth tokens; if the server rotated the refresh token, the user has to connect again [connectionId=${current.id}] [dynamicSecretId=${dynamicSecret.id}]`
        );
        throw error;
      }

      if (!updated) return await issueStoredOrThrow(replacedDuringRefresh);
      return toIssued(updated, nextSecrets, result.requestedAt);
    } finally {
      await lock.release().catch(() => {});
    }
  };

  const hasConnections = async (dynamicSecretId: string) =>
    Boolean(await dynamicSecretOAuthConnectionDAL.findOne({ dynamicSecretId }));

  return {
    startAuthorization,
    completeAuthorization,
    listConnections,
    getConnection,
    deleteConnection,
    revokeConnectionsOfDynamicSecret,
    issueAccessToken,
    hasConnections
  };
};
