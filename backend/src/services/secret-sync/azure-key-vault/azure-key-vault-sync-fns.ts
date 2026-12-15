/* eslint-disable no-await-in-loop */
import { AxiosError } from "axios";

import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import {
  getAzureConnectionAccessToken,
  requestWithAzureKeyVaultGateway
} from "@app/services/app-connection/azure-key-vault/azure-key-vault-connection-fns";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";
import { TSecretMap } from "@app/services/secret-sync/secret-sync-types";

import { SecretSyncError } from "../secret-sync-errors";
import {
  assertUniqueAzureKeyVaultSecretNames,
  findInfisicalSecretKeyForAzureKeyVaultName,
  infisicalImportKeyFromAzureKeyVaultName,
  normalizeAzureKeyVaultSecretName,
  toAzureKeyVaultSecretName
} from "./azure-key-vault-secret-name";
import { GetAzureKeyVaultSecret, TAzureKeyVaultSyncWithCredentials } from "./azure-key-vault-sync-types";

type TAzureKeyVaultSyncFactoryDeps = {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "updateById">;
  kmsDataKeyService: TKmsDataKeyService;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  instanceConfigService: TInstanceConfigService;
};

// the effective gateway is resolved up front, so callers thread a connection that only carries a gatewayId
type TGatewayConnection = { gatewayId?: string | null; gatewayPoolId?: string | null };

const AZURE_KEY_VAULT_CERTIFICATE_CONTENT_TYPES = ["application/x-pkcs12", "application/x-pem-file"];

export const azureKeyVaultSyncFactory = ({
  kmsDataKeyService,
  appConnectionDAL,
  gatewayConnectionService,
  gatewayRoutingService,
  oidcIssuerService,
  instanceConfigService
}: TAzureKeyVaultSyncFactoryDeps) => {
  const $getAzureKeyVaultSecrets = async (
    accessToken: string,
    vaultBaseUrl: string,
    gatewayConnection: TGatewayConnection,
    { disableCertificateImport = false }: { disableCertificateImport?: boolean } = {}
  ) => {
    const paginateAzureKeyVaultSecrets = async () => {
      let result: GetAzureKeyVaultSecret[] = [];

      let currentUrl = `${vaultBaseUrl}/secrets?api-version=7.3`;

      while (currentUrl) {
        const res = await requestWithAzureKeyVaultGateway<{ value: GetAzureKeyVaultSecret; nextLink: string }>(
          gatewayConnection,
          gatewayConnectionService,
          {
            method: "GET",
            url: currentUrl,
            headers: {
              Authorization: `Bearer ${accessToken}`
            }
          }
        );

        result = result.concat(res.data.value);
        currentUrl = res.data.nextLink;
      }

      return result;
    };

    const getAzureKeyVaultSecrets = await paginateAzureKeyVaultSecrets();

    // certificate-backed secrets have a contentType of application/x-pkcs12 or application/x-pem-file;
    // filter them out at the list stage if the option is enabled (avoids fetching their values too)
    const visibleSecrets = disableCertificateImport
      ? getAzureKeyVaultSecrets.filter(
          (secret) => !AZURE_KEY_VAULT_CERTIFICATE_CONTENT_TYPES.includes(secret.contentType ?? "")
        )
      : getAzureKeyVaultSecrets;

    const enabledAzureKeyVaultSecrets = visibleSecrets.filter((secret) => secret.attributes.enabled);

    // disabled keys to skip sending updates to
    const disabledAzureKeyVaultSecretKeys = visibleSecrets
      .filter(({ attributes }) => !attributes.enabled)
      .map((getAzureKeyVaultSecret) => {
        return getAzureKeyVaultSecret.id.substring(getAzureKeyVaultSecret.id.lastIndexOf("/") + 1);
      });

    let lastSlashIndex: number;
    const res = (
      await Promise.all(
        enabledAzureKeyVaultSecrets.map(async (getAzureKeyVaultSecret) => {
          if (!lastSlashIndex) {
            lastSlashIndex = getAzureKeyVaultSecret.id.lastIndexOf("/");
          }

          const azureKeyVaultSecret = await requestWithAzureKeyVaultGateway<GetAzureKeyVaultSecret>(
            gatewayConnection,
            gatewayConnectionService,
            {
              method: "GET",
              url: `${getAzureKeyVaultSecret.id}?api-version=7.3`,
              headers: {
                Authorization: `Bearer ${accessToken}`
              }
            }
          );

          return {
            ...azureKeyVaultSecret.data,
            key: getAzureKeyVaultSecret.id.substring(lastSlashIndex + 1)
          };
        })
      )
    ).reduce(
      (obj, secret) => ({
        ...obj,
        [secret.key]: secret
      }),
      {} as Record<string, GetAzureKeyVaultSecret>
    );

    return {
      vaultSecrets: res,
      disabledAzureKeyVaultSecretKeys
    };
  };

  const syncSecrets = async (secretSync: TAzureKeyVaultSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    assertUniqueAzureKeyVaultSecretNames(Object.keys(secretMap));
    const { connection } = secretSync;

    const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: connection.gatewayId,
      gatewayPoolId: connection.gatewayPoolId
    });
    const gatewayConnection: TGatewayConnection = { gatewayId: effectiveGatewayId, gatewayPoolId: null };

    const { accessToken } = await getAzureConnectionAccessToken(
      connection.id,
      appConnectionDAL,
      kmsDataKeyService,
      oidcIssuerService,
      instanceConfigService
    );

    const { vaultSecrets, disabledAzureKeyVaultSecretKeys } = await $getAzureKeyVaultSecrets(
      accessToken,
      secretSync.destinationConfig.vaultBaseUrl,
      gatewayConnection,
      { disableCertificateImport: secretSync.syncOptions.disableCertificateImport }
    );

    const setSecrets: {
      key: string;
      value: string;
    }[] = [];

    const deleteSecrets: string[] = [];

    const vaultKeysByNormalizedName = new Map(
      Object.keys(vaultSecrets).map((key) => [normalizeAzureKeyVaultSecretName(key), key])
    );

    Object.keys(secretMap).forEach((infisicalKey) => {
      const hyphenatedKey = toAzureKeyVaultSecretName(infisicalKey);
      const vaultKey = vaultKeysByNormalizedName.get(normalizeAzureKeyVaultSecretName(infisicalKey));
      if (!vaultKey) {
        // case: secret has been created
        setSecrets.push({
          key: hyphenatedKey,
          value: secretMap[infisicalKey].value
        });
      } else if (secretMap[infisicalKey].value !== vaultSecrets[vaultKey].value) {
        // case: secret has been updated
        setSecrets.push({
          key: vaultKey,
          value: secretMap[infisicalKey].value
        });
      }
    });

    Object.keys(vaultSecrets).forEach((key) => {
      if (!findInfisicalSecretKeyForAzureKeyVaultName(key, secretMap)) {
        deleteSecrets.push(key);
      }
    });

    const setSecretAzureKeyVault = async ({ key, value }: { key: string; value: string }) => {
      let isSecretSet = false;
      let syncError: Error | null = null;
      let maxTries = 6;
      if (disabledAzureKeyVaultSecretKeys.some((disabledKey) => disabledKey.toLowerCase() === key.toLowerCase()))
        return;

      while (!isSecretSet && maxTries > 0) {
        // try to set secret
        try {
          await requestWithAzureKeyVaultGateway(gatewayConnection, gatewayConnectionService, {
            method: "PUT",
            url: `${secretSync.destinationConfig.vaultBaseUrl}/secrets/${key}?api-version=7.3`,
            data: {
              value
            },
            headers: {
              Authorization: `Bearer ${accessToken}`
            }
          });

          isSecretSet = true;
        } catch (err) {
          syncError = err as Error;
          if (err instanceof AxiosError) {
            // eslint-disable-next-line
            if (err.response?.data?.error?.innererror?.code === "ObjectIsDeletedButRecoverable") {
              await requestWithAzureKeyVaultGateway(gatewayConnection, gatewayConnectionService, {
                method: "POST",
                url: `${secretSync.destinationConfig.vaultBaseUrl}/deletedsecrets/${key}/recover?api-version=7.3`,
                data: {},
                headers: {
                  Authorization: `Bearer ${accessToken}`
                }
              });

              await new Promise((resolve) => {
                setTimeout(resolve, 10_000);
              });
            } else {
              await new Promise((resolve) => {
                setTimeout(resolve, 10_000);
              });
              maxTries -= 1;
            }
          }
        }
      }

      if (!isSecretSet) {
        throw new SecretSyncError({
          error: syncError,
          secretKey: key
        });
      }
    };

    for await (const setSecret of setSecrets) {
      const { key, value } = setSecret;
      await setSecretAzureKeyVault({
        key,
        value
      });
    }

    if (secretSync.syncOptions.disableSecretDeletion) return;

    const environmentSlug = secretSync.environment?.slug || "";
    const { keySchema } = secretSync.syncOptions;

    // The key schema is written with Infisical separators, so compare it against the Infisical form
    // of the vault name (`dev-FOO` must match `{{environment}}_{{secretKey}}`).
    for await (const deleteSecretKey of deleteSecrets.filter(
      (secret) =>
        matchesSchema(
          infisicalImportKeyFromAzureKeyVaultName(secret, environmentSlug, keySchema),
          environmentSlug,
          keySchema
        ) && !setSecrets.find((setSecret) => setSecret.key === secret)
    )) {
      await requestWithAzureKeyVaultGateway(gatewayConnection, gatewayConnectionService, {
        method: "DELETE",
        url: `${secretSync.destinationConfig.vaultBaseUrl}/secrets/${deleteSecretKey}?api-version=7.3`,
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      });
    }
  };

  const removeSecrets = async (secretSync: TAzureKeyVaultSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    const { connection } = secretSync;

    const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: connection.gatewayId,
      gatewayPoolId: connection.gatewayPoolId
    });
    const gatewayConnection: TGatewayConnection = { gatewayId: effectiveGatewayId, gatewayPoolId: null };

    const { accessToken } = await getAzureConnectionAccessToken(
      connection.id,
      appConnectionDAL,
      kmsDataKeyService,
      oidcIssuerService,
      instanceConfigService
    );

    const { vaultSecrets, disabledAzureKeyVaultSecretKeys } = await $getAzureKeyVaultSecrets(
      accessToken,
      secretSync.destinationConfig.vaultBaseUrl,
      gatewayConnection,
      { disableCertificateImport: secretSync.syncOptions.disableCertificateImport }
    );

    for await (const [key] of Object.entries(vaultSecrets)) {
      if (findInfisicalSecretKeyForAzureKeyVaultName(key, secretMap)) {
        if (!disabledAzureKeyVaultSecretKeys.includes(key)) {
          await requestWithAzureKeyVaultGateway(gatewayConnection, gatewayConnectionService, {
            method: "DELETE",
            url: `${secretSync.destinationConfig.vaultBaseUrl}/secrets/${key}?api-version=7.3`,
            headers: {
              Authorization: `Bearer ${accessToken}`
            }
          });
        }
      }
    }
  };

  const getSecrets = async (secretSync: TAzureKeyVaultSyncWithCredentials) => {
    const { connection } = secretSync;

    const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: connection.gatewayId,
      gatewayPoolId: connection.gatewayPoolId
    });
    const gatewayConnection: TGatewayConnection = { gatewayId: effectiveGatewayId, gatewayPoolId: null };

    const { accessToken } = await getAzureConnectionAccessToken(
      connection.id,
      appConnectionDAL,
      kmsDataKeyService,
      oidcIssuerService,
      instanceConfigService
    );

    const { vaultSecrets, disabledAzureKeyVaultSecretKeys } = await $getAzureKeyVaultSecrets(
      accessToken,
      secretSync.destinationConfig.vaultBaseUrl,
      gatewayConnection,
      { disableCertificateImport: secretSync.syncOptions.disableCertificateImport }
    );

    const secretMap: TSecretMap = {};
    const environmentSlug = secretSync.environment?.slug || "";
    const { keySchema } = secretSync.syncOptions;

    Object.keys(vaultSecrets).forEach((key) => {
      if (!disabledAzureKeyVaultSecretKeys.includes(key)) {
        // Keep hyphens that belong to the secret name. Only key-schema separators are
        // restored to underscores, so the shared schema strip can remove the wrapper.
        const importKey = infisicalImportKeyFromAzureKeyVaultName(key, environmentSlug, keySchema);
        secretMap[importKey] = {
          value: vaultSecrets[key].value
        };
      }
    });

    return secretMap;
  };

  return {
    syncSecrets,
    removeSecrets,
    getSecrets
  };
};
