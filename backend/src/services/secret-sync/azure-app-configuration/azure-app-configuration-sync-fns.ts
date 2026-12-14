/* eslint-disable no-await-in-loop */
import https from "https";

import {
  TConnectionAccessService,
  getAzureKeyVaultConnectionAccessToken
} from "@app/domains/platform/app-connections/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { request } from "@app/lib/config/request";
import { isValidAzureAppConfigurationUrl } from "@app/lib/validator";
import { isAzureKeyVaultReference } from "@app/services/integration-auth/integration-sync-secret-fns";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { SecretSyncError } from "@app/services/secret-sync/secret-sync-errors";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";
import { TSecretMap } from "@app/services/secret-sync/secret-sync-types";

import { TAzureAppConfigurationSyncWithCredentials } from "./azure-app-configuration-sync-types";

type TAzureAppConfigurationSyncFactoryDeps = {
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "reveal" | "saveRefreshedCredentials">;
  kmsDataKeyService: TKmsDataKeyService;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  instanceConfigService: TInstanceConfigService;
};

interface AzureAppConfigKeyValue {
  key: string;
  value: string;
  label?: string;
}

export const azureAppConfigurationSyncFactory = ({
  kmsDataKeyService,
  connectionAccessService,
  oidcIssuerService,
  instanceConfigService
}: TAzureAppConfigurationSyncFactoryDeps) => {
  const $getCompleteAzureAppConfigValues = async (accessToken: string, baseURL: string, url: string) => {
    let result: AzureAppConfigKeyValue[] = [];
    let currentUrl = url;

    while (currentUrl) {
      const res = await request.get<{ items: AzureAppConfigKeyValue[]; ["@nextLink"]: string }>(currentUrl, {
        baseURL,
        headers: {
          Authorization: `Bearer ${accessToken}`
        },
        // we force IPV4 because docker setup fails with ipv6
        httpsAgent: new https.Agent({
          family: 4
        })
      });

      result = result.concat(res.data.items);
      currentUrl = res.data?.["@nextLink"];
    }

    return result;
  };

  const $deleteAzureSecret = async (accessToken: string, configurationUrl: string, key: string, label?: string) => {
    await request.delete(`${configurationUrl}/kv/${key}?api-version=2023-11-01`, {
      headers: {
        Authorization: `Bearer ${accessToken}`
      },
      ...(label &&
        label.length > 0 && {
          params: {
            label
          }
        }),
      httpsAgent: new https.Agent({
        family: 4
      })
    });
  };

  const $assertValidConfigurationUrl = (configurationUrl: string) => {
    if (!isValidAzureAppConfigurationUrl(configurationUrl)) {
      throw new SecretSyncError({
        message: "Invalid Azure App Configuration URL. Use the store endpoint, https://<store-name>.azconfig.io.",
        shouldRetry: false
      });
    }
  };

  const syncSecrets = async (secretSync: TAzureAppConfigurationSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    $assertValidConfigurationUrl(secretSync.destinationConfig.configurationUrl);

    const { accessToken } = await getAzureKeyVaultConnectionAccessToken(
      secretSync.connectionId,
      connectionAccessService,
      kmsDataKeyService,
      oidcIssuerService,
      instanceConfigService
    );

    const azureAppConfigValuesUrl = `/kv?api-version=2023-11-01${
      secretSync.destinationConfig.label ? `&label=${secretSync.destinationConfig.label}` : "&label=%00"
    }`;

    const azureAppConfigValuesUrlAllSecrets = `/kv?api-version=2023-11-01`;

    const azureAppConfigSecretsLabeled = Object.fromEntries(
      (
        await $getCompleteAzureAppConfigValues(
          accessToken,
          secretSync.destinationConfig.configurationUrl,
          azureAppConfigValuesUrl
        )
      ).map((entry) => [entry.key, entry.value])
    );

    const azureAppConfigSecrets = Object.fromEntries(
      (
        await $getCompleteAzureAppConfigValues(
          accessToken,
          secretSync.destinationConfig.configurationUrl,
          azureAppConfigValuesUrlAllSecrets
        )
      ).map((entry) => [
        entry.key,
        {
          value: entry.value,
          label: entry.label
        }
      ])
    );

    // add the secrets to azure app config, that are in infisical
    for await (const key of Object.keys(secretMap)) {
      if (!(key in azureAppConfigSecretsLabeled) || secretMap[key]?.value !== azureAppConfigSecretsLabeled[key]) {
        await request.put(
          `${secretSync.destinationConfig.configurationUrl}/kv/${key}?api-version=2023-11-01`,
          {
            value: secretMap[key]?.value,
            ...(isAzureKeyVaultReference(secretMap[key]?.value || "") && {
              content_type: "application/vnd.microsoft.appconfig.keyvaultref+json;charset=utf-8"
            })
          },
          {
            ...(secretSync.destinationConfig.label && {
              params: {
                label: secretSync.destinationConfig.label
              }
            }),

            headers: {
              Authorization: `Bearer ${accessToken}`
            },
            httpsAgent: new https.Agent({
              family: 4
            })
          }
        );
      }
    }

    if (secretSync.syncOptions.disableSecretDeletion) return;

    for await (const key of Object.keys(azureAppConfigSecrets)) {
      // eslint-disable-next-line no-continue
      if (!matchesSchema(key, secretSync.environment?.slug || "", secretSync.syncOptions.keySchema)) continue;

      const azureSecret = azureAppConfigSecrets[key];
      if (
        !(key in secretMap) ||
        secretMap[key] === null ||
        (azureSecret.label && azureSecret.label !== secretSync.destinationConfig.label) ||
        (!azureSecret.label && secretSync.destinationConfig.label)
      ) {
        await $deleteAzureSecret(accessToken, secretSync.destinationConfig.configurationUrl, key, azureSecret.label);
      }
    }
  };

  const removeSecrets = async (secretSync: TAzureAppConfigurationSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    $assertValidConfigurationUrl(secretSync.destinationConfig.configurationUrl);

    const { accessToken } = await getAzureKeyVaultConnectionAccessToken(
      secretSync.connectionId,
      connectionAccessService,
      kmsDataKeyService,
      oidcIssuerService,
      instanceConfigService
    );

    const azureAppConfigValuesUrl = `/kv?api-version=2023-11-01${
      secretSync.destinationConfig.label ? `&label=${secretSync.destinationConfig.label}` : "&label=%00"
    }`;

    const azureAppConfigSecrets = Object.fromEntries(
      (
        await $getCompleteAzureAppConfigValues(
          accessToken,
          secretSync.destinationConfig.configurationUrl,
          azureAppConfigValuesUrl
        )
      ).map((entry) => [entry.key, entry.value])
    );

    for await (const infisicalKey of Object.keys(secretMap)) {
      if (infisicalKey in azureAppConfigSecrets) {
        await $deleteAzureSecret(
          accessToken,
          secretSync.destinationConfig.configurationUrl,
          infisicalKey,
          secretSync.destinationConfig.label
        );
      }
    }
  };

  const getSecrets = async (secretSync: TAzureAppConfigurationSyncWithCredentials) => {
    $assertValidConfigurationUrl(secretSync.destinationConfig.configurationUrl);

    const { accessToken } = await getAzureKeyVaultConnectionAccessToken(
      secretSync.connectionId,
      connectionAccessService,
      kmsDataKeyService,
      oidcIssuerService,
      instanceConfigService
    );

    const secretMap: TSecretMap = {};

    const azureAppConfigValuesUrl = `/kv?api-version=2023-11-01${
      secretSync.destinationConfig.label ? `&label=${secretSync.destinationConfig.label}` : "&label=%00"
    }`;

    const azureAppConfigSecrets = Object.fromEntries(
      (
        await $getCompleteAzureAppConfigValues(
          accessToken,
          secretSync.destinationConfig.configurationUrl,
          azureAppConfigValuesUrl
        )
      ).map((entry) => [entry.key, entry.value])
    );

    Object.keys(azureAppConfigSecrets).forEach((key) => {
      secretMap[key] = {
        value: azureAppConfigSecrets[key]
      };
    });

    return secretMap;
  };

  return {
    syncSecrets,
    removeSecrets,
    getSecrets
  };
};
