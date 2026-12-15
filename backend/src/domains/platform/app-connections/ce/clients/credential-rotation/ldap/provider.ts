import ldap from "@infisical/ldapjs";

import { RuleViolationError } from "@app/domains/lib/errors";
import { generatePassword } from "@app/ee/services/secret-rotation-v2/shared/utils";
import { logger } from "@app/lib/logger";

import {
  TLdapCredentialRotationCredentials,
  TLdapGeneratedCredential,
  TLdapStrategyConfig
} from "../../../models/credential-rotation/ldap-credential-rotation-types";
import { LdapConnectionMethod, LdapProvider } from "../../../models/providers/ldap/ldap-connection-enums";
import { TLdapConnectionConfig } from "../../../models/providers/ldap/ldap-connection-types";
import {
  TCredentialRotationCreateCredential,
  TCredentialRotationIssueInitialCredentials,
  TCredentialRotationMergeCredentials,
  TCredentialRotationProviderFactory,
  TCredentialRotationProviderServices,
  TCredentialRotationRevokeCredential,
  TCredentialRotationValidateMethod
} from "../../../services/dependencies";
import { activeDirectoryPasswordChange, LdapClient } from "../../ldap/client";

const buildPasswordChanges = (provider: LdapProvider, currentPassword: string, newPassword: string): ldap.Change[] => {
  switch (provider) {
    case LdapProvider.ActiveDirectory:
      return activeDirectoryPasswordChange(currentPassword, newPassword);
    default:
      throw new RuleViolationError({ message: `Unsupported LDAP provider: ${provider as string}` });
  }
};

const modifyLdapPassword = async (
  connectionConfig: TLdapConnectionConfig,
  newPassword: string,
  connectionName: string,
  services: TCredentialRotationProviderServices
): Promise<string | undefined> => {
  const { credentials } = connectionConfig;

  if (!credentials.url.startsWith("ldaps")) {
    throw new RuleViolationError({ message: "Credential rotation requires an LDAPS connection" });
  }

  const changes = buildPasswordChanges(credentials.provider, credentials.password, newPassword);

  return new LdapClient(connectionConfig, services).modifyPassword({
    dn: credentials.dn,
    changes,
    errorSeparator: "--",
    trace: {
      onSearchReferral: (referral, { searchBase, upn }) => {
        logger.info(
          {
            searchBase,
            upn,
            referralDn: referral.dn,
            referralUrls: referral.referrals ?? []
          },
          `LDAP DN resolution received referral [searchBase=${searchBase}] [upn=${upn}]`
        );
      },
      onSucceededAfterReferrals: ({ totalHops, finalUrl }) => {
        logger.info(
          { connectionName, totalHops, finalUrl },
          `credentialRotation: LDAP modify succeeded after referral chase [connection=${connectionName}]`
        );
      },
      onReferral: (referral, { hop, resolved, currentUrl }) => {
        logger.info(
          {
            connectionName,
            hop,
            referralSource: referral.referralSource,
            referralDn: referral.dn,
            referralUrls: referral.referrals,
            referralTarget: resolved?.target,
            targetSource: resolved?.source,
            currentUrl
          },
          `credentialRotation: LDAP referral received [connection=${connectionName}]`
        );
      }
    }
  });
};

const verifyLdapCredentials = async (
  connectionConfig: TLdapConnectionConfig,
  services: TCredentialRotationProviderServices,
  urlOverride?: string
): Promise<void> => {
  const config = urlOverride
    ? { ...connectionConfig, credentials: { ...connectionConfig.credentials, url: urlOverride } }
    : connectionConfig;

  await new LdapClient(config, services).execute(async () => {});
};

export const ldapCredentialRotationProviderFactory: TCredentialRotationProviderFactory<
  TLdapStrategyConfig,
  TLdapGeneratedCredential
> = (connection, services) => {
  const buildConnectionConfig = (credentials: TLdapCredentialRotationCredentials): TLdapConnectionConfig => ({
    method: LdapConnectionMethod.SimpleBind as const,
    app: connection.app as TLdapConnectionConfig["app"],
    credentials,
    gatewayId: connection.gatewayId ?? null,
    gatewayPoolId: connection.gatewayPoolId ?? null,
    orgId: connection.orgId
  });

  const validateConnectionMethod: TCredentialRotationValidateMethod = (method) => {
    if (method !== LdapConnectionMethod.SimpleBind) {
      throw new RuleViolationError({
        message: "Credential rotation is only supported for Simple Bind auth method"
      });
    }
  };

  const issueInitialCredentials: TCredentialRotationIssueInitialCredentials<
    TLdapStrategyConfig,
    TLdapGeneratedCredential
  > = async (credentials) => {
    const ldapCredentials = credentials as TLdapCredentialRotationCredentials;
    const connectionConfig = buildConnectionConfig(ldapCredentials);

    const strategyConfig: TLdapStrategyConfig = { provider: ldapCredentials.provider };

    const newPassword = generatePassword();

    const referredUrl = await modifyLdapPassword(connectionConfig, newPassword, connection.name, services);

    const updatedCredentials = {
      ...ldapCredentials,
      password: newPassword
    };

    const verifyConfig = buildConnectionConfig(updatedCredentials);

    try {
      await verifyLdapCredentials(verifyConfig, services, referredUrl);
    } catch (verifyError) {
      logger.error(
        verifyError,
        `credentialRotation: LDAP verification failed after password change, attempting revert [connection=${connection.name}]`
      );
      try {
        const revertConfig = buildConnectionConfig(updatedCredentials);
        await modifyLdapPassword(revertConfig, ldapCredentials.password, connection.name, services);
        logger.info(`credentialRotation: LDAP password reverted successfully [connection=${connection.name}]`);
      } catch (revertError) {
        logger.error(
          revertError,
          `credentialRotation: LDAP password revert failed -- connection may require manual repair [connection=${connection.name}]`
        );
      }
      throw verifyError;
    }

    logger.info(`credentialRotation: LDAP initial credential rotation succeeded [connection=${connection.name}]`);

    const now = new Date().toISOString();
    const generatedCredential: TLdapGeneratedCredential = {
      dn: ldapCredentials.dn,
      password: newPassword,
      createdAt: now
    };

    return {
      strategyConfig,
      generatedCredentials: [generatedCredential, null],
      updatedCredentials
    };
  };

  const createCredential: TCredentialRotationCreateCredential<TLdapStrategyConfig, TLdapGeneratedCredential> = async (
    _strategyConfig,
    credentials
  ) => {
    const ldapCredentials = credentials as TLdapCredentialRotationCredentials;
    const connectionConfig = buildConnectionConfig(ldapCredentials);

    const newPassword = generatePassword();

    const referredUrl = await modifyLdapPassword(connectionConfig, newPassword, connection.name, services);

    const updatedCredentials = { ...ldapCredentials, password: newPassword };
    const verifyConfig = buildConnectionConfig(updatedCredentials);

    try {
      await verifyLdapCredentials(verifyConfig, services, referredUrl);
    } catch (verifyError) {
      logger.error(
        verifyError,
        `credentialRotation: LDAP verification failed after password change, attempting revert [connection=${connection.name}]`
      );
      try {
        const revertConfig = buildConnectionConfig(updatedCredentials);
        await modifyLdapPassword(revertConfig, ldapCredentials.password, connection.name, services);
        logger.info(`credentialRotation: LDAP password reverted successfully [connection=${connection.name}]`);
      } catch (revertError) {
        logger.error(
          revertError,
          `credentialRotation: LDAP password revert failed -- connection may require manual repair [connection=${connection.name}]`
        );
      }
      throw verifyError;
    }

    logger.info(`credentialRotation: LDAP credential rotation succeeded [connection=${connection.name}]`);

    return {
      dn: ldapCredentials.dn,
      password: newPassword,
      createdAt: new Date().toISOString()
    };
  };

  const mergeCredentials: TCredentialRotationMergeCredentials<TLdapGeneratedCredential> = (
    currentCredentials,
    newCredential
  ) => {
    return { ...currentCredentials, password: newCredential.password };
  };

  const revokeCredential: TCredentialRotationRevokeCredential<
    TLdapStrategyConfig,
    TLdapGeneratedCredential
  > = async () => {
    // LDAP accounts have a single password. When a new password is set,
    // the old one is immediately invalid. No explicit revocation needed.
  };

  return {
    validateConnectionMethod,
    issueInitialCredentials,
    createCredential,
    mergeCredentials,
    revokeCredential
  };
};
