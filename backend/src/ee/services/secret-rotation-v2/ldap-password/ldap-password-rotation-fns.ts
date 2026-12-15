import ldap from "@infisical/ldapjs";

import {
  activeDirectoryPasswordChange,
  activeDirectoryPasswordReset,
  LdapClient,
  LdapProvider,
  TLdapConnection
} from "@app/domains/platform/app-connections/ce/module";
import {
  TRotationFactory,
  TRotationFactoryCheckActiveCredentials,
  TRotationFactoryGetSecretsPayload,
  TRotationFactoryIssueCredentials,
  TRotationFactoryRevokeCredentials,
  TRotationFactoryRotateCredentials
} from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";
import { logger } from "@app/lib/logger";
import { generatePasswordWithConstraints } from "@app/services/secret-validation-rule/secret-validation-rule-password-generator";

import { generatePassword } from "../shared/utils";
import {
  LdapPasswordRotationMethod,
  TLdapPasswordRotationGeneratedCredentials,
  TLdapPasswordRotationInput,
  TLdapPasswordRotationWithConnection
} from "./ldap-password-rotation-types";

export const ldapPasswordRotationFactory: TRotationFactory<
  TLdapPasswordRotationWithConnection,
  TLdapPasswordRotationGeneratedCredentials,
  TLdapPasswordRotationInput["temporaryParameters"]
> = (
  secretRotation,
  connectionAccessService,
  _kmsDataKeyService,
  gatewayConnectionService,
  gatewayRoutingService,
  _keyStore,
  _instanceConfigService,
  passwordValidationContext
) => {
  const { connection, parameters, secretsMapping, activeIndex } = secretRotation;

  const { dn, passwordRequirements } = parameters;

  let resolvedConnection: typeof connection | undefined;
  const getResolvedConnection = async () => {
    if (!resolvedConnection) {
      const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
        gatewayId: connection.gatewayId,
        gatewayPoolId: connection.gatewayPoolId
      });
      resolvedConnection = { ...connection, gatewayId: effectiveGatewayId, gatewayPoolId: null };
    }
    return resolvedConnection;
  };

  const referralSourceOf = (referral: { referralSource?: string }) =>
    referral.referralSource === "search" ? "search" : "modify";

  const $verifyCredentials = async (
    verifyOpts: Pick<TLdapConnection["credentials"], "dn" | "password"> & { url?: string }
  ) => {
    try {
      const conn = await getResolvedConnection();
      await new LdapClient(
        { ...conn, credentials: { ...conn.credentials, ...verifyOpts } },
        {
          gatewayConnectionService
        }
      ).execute(async () => {});
    } catch (error) {
      throw new Error(`Failed to verify credentials - ${(error as Error).message}`);
    }
  };

  const $rotatePassword = async (currentPassword?: string) => {
    const { credentials } = connection;

    if (!credentials.url.startsWith("ldaps")) throw new Error("Password Rotation requires an LDAPS connection");

    const isConnectionRotation = credentials.dn === dn;
    const password = passwordValidationContext
      ? generatePasswordWithConstraints(passwordValidationContext.constraints)
      : generatePassword(passwordRequirements);

    const rotationContext = {
      targetDn: dn,
      connectionDn: credentials.dn,
      originalUrl: credentials.url,
      provider: credentials.provider,
      isConnectionRotation,
      rotationId: secretRotation.id,
      connectionId: connection.id,
      gatewayId: connection.gatewayId ?? null
    };

    logger.info(rotationContext, "LDAP password rotation starting");

    let changes: ldap.Change[] | ldap.Change;
    let rotationStrategy: string;

    switch (credentials.provider) {
      case LdapProvider.ActiveDirectory:
        if (isConnectionRotation || currentPassword) {
          rotationStrategy = "delete+add (connection principal or current password provided)";
          changes = activeDirectoryPasswordChange(currentPassword || credentials.password, password);
        } else {
          rotationStrategy = "replace (target principal, admin-driven)";
          changes = activeDirectoryPasswordReset(password);
        }
        break;
      default:
        throw new Error(`Unhandled provider: ${credentials.provider as LdapProvider}`);
    }

    logger.info({ ...rotationContext, rotationStrategy }, "LDAP password rotation — modify strategy determined");

    const connectionCredentials = currentPassword ? { ...credentials, password: currentPassword, dn } : credentials;

    const referredUrl = await new LdapClient(
      { ...connection, credentials: connectionCredentials },
      {
        gatewayConnectionService,
        // resolved once, so every referral hop and the verification below go through the same gateway
        gatewayRoutingService: {
          resolveEffectiveGatewayId: async () => (await getResolvedConnection()).gatewayId ?? null
        }
      }
    ).modifyPassword({
      dn,
      changes,
      errorSeparator: "\u2014",
      trace: {
        onSearchReferral: (referral, { searchBase, upn }) => {
          logger.info(
            {
              searchBase,
              upn,
              referralDn: referral.dn,
              referralUrls: referral.referrals ?? []
            },
            `LDAP DN resolution received referral — propagating for upstream chase [searchBase=${searchBase}] [upn=${upn}] [referralDn=${referral.dn}]`
          );
        },
        onResolveDnError: (error) => {
          logger.error(error, "LDAP Failed to get DN");
        },
        onModifyAttempt: ({ url, bindDn }) => {
          logger.info({ targetDn: dn, url, bindDn }, "LDAP password rotation — attempting modify operation");
        },
        onSearchReferralCaptured: (referral, { url }) => {
          logger.info(
            {
              errorDn: referral.dn,
              referralUrls: referral.referrals,
              targetDn: dn,
              url
            },
            `LDAP search referral — captured before gateway proxy [targetDn=${dn}] [url=${url}] [errorDn=${referral.dn}]`
          );
        },
        onDnResolved: ({ resolvedDn, url }) => {
          logger.info({ inputDn: dn, resolvedDn, url }, "LDAP password rotation — DN resolved, executing modify");
        },
        onModifyReferralCaptured: (referral, { userDn, url }) => {
          logger.info(
            {
              errorDn: referral.dn,
              referralUrls: referral.referrals,
              targetDn: userDn,
              url
            },
            `LDAP modify referral — captured before gateway proxy [targetDn=${userDn}] [url=${url}] [errorDn=${referral.dn}]`
          );
        },
        onModifyError: (err, { userDn, url }) => {
          logger.debug(
            { errorMessage: err.message, errorName: err.name, targetDn: userDn, url },
            `LDAP modify error (non-referral) [targetDn=${userDn}] [url=${url}] [errorName=${err.name}]`
          );
        },
        onModifySucceeded: ({ url }) => {
          logger.info({ targetDn: dn, url }, "LDAP password rotation — modify succeeded");
        },
        onSucceededAfterReferrals: ({ totalHops, finalUrl }) => {
          logger.info(
            { ...rotationContext, totalHops, finalUrl },
            "LDAP password rotation — modify succeeded after referral chase"
          );
        },
        onModifyFailed: (errObj, { hop, lastUrl, referredUrl: failedReferredUrl }) => {
          logger.error(
            {
              ...rotationContext,
              hop,
              lastUrl,
              referredUrl: failedReferredUrl,
              errorName: errObj.name,
              errorMessage: errObj.message
            },
            "LDAP password rotation — non-referral error during modify"
          );
        },
        onMaxReferralHops: (referral, { maxHops, lastUrl }) => {
          logger.error(
            {
              ...rotationContext,
              maxHops,
              referralSource: referralSourceOf(referral),
              lastReferralDn: referral.dn,
              referralUrls: referral.referrals,
              lastUrl
            },
            "LDAP password rotation — maximum referral hops exceeded"
          );
        },
        onReferral: (referral, { hop, resolved, currentUrl }) => {
          const referralSource = referralSourceOf(referral);
          const referralTarget = resolved?.target ?? null;
          const targetSource = resolved?.source ?? "none";
          logger.info(
            {
              ...rotationContext,
              hop,
              referralSource,
              referralDn: referral.dn,
              referralUrls: referral.referrals,
              referralTarget,
              targetSource,
              currentUrl
            },
            `LDAP referral received during ${referralSource} — resolving chase target [referralDn=${referral.dn}] [referralTarget=${referralTarget}] [targetSource=${targetSource}] [currentUrl=${currentUrl}]`
          );
        },
        onReferralLoop: (referral, { referredUrl: loopUrl, visitedUrls, resolved }) => {
          const referralSource = referralSourceOf(referral);
          logger.error(
            { ...rotationContext, referredUrl: loopUrl, visitedUrls, targetSource: resolved.source, referralSource },
            `LDAP password rotation — referral chase would loop to an already-visited URL, aborting [referredUrl=${loopUrl}] [referralSource=${referralSource}]`
          );
        },
        onFollowReferral: (referral, { hop, resolved, referredUrl: followedUrl }) => {
          const referralSource = referralSourceOf(referral);
          logger.info(
            {
              ...rotationContext,
              hop,
              referralSource,
              referralTarget: resolved.target,
              targetSource: resolved.source,
              referredUrl: followedUrl,
              originalUrl: credentials.url
            },
            `LDAP referral detected during ${referralSource} — chasing to referred domain controller`
          );
        }
      }
    });

    const verifyUrl = referredUrl || credentials.url;
    logger.info(
      { ...rotationContext, verifyUrl, wasReferred: !!referredUrl },
      "LDAP password rotation — verifying new credentials"
    );

    await $verifyCredentials({ dn, password, ...(referredUrl ? { url: referredUrl } : {}) });

    logger.info(
      { ...rotationContext, verifyUrl, wasReferred: !!referredUrl },
      "LDAP password rotation — credential verification succeeded"
    );

    if (isConnectionRotation) {
      const updatedCredentials: TLdapConnection["credentials"] = {
        ...credentials,
        password
      };

      await connectionAccessService.saveRefreshedCredentials(connection.id, updatedCredentials);

      logger.info(
        { ...rotationContext },
        "LDAP password rotation — connection credentials updated (connection principal rotation)"
      );
    }

    logger.info(
      { ...rotationContext, wasReferred: !!referredUrl, referredUrl },
      "LDAP password rotation completed successfully"
    );

    return { dn, password };
  };

  const issueCredentials: TRotationFactoryIssueCredentials<
    TLdapPasswordRotationGeneratedCredentials,
    TLdapPasswordRotationInput["temporaryParameters"]
  > = async (callback, temporaryParameters) => {
    const credentials = await $rotatePassword(
      parameters.rotationMethod === LdapPasswordRotationMethod.TargetPrincipal
        ? temporaryParameters?.password
        : undefined
    );

    return callback(credentials);
  };

  const revokeCredentials: TRotationFactoryRevokeCredentials<TLdapPasswordRotationGeneratedCredentials> = async (
    credentialsToRevoke,
    callback
  ) => {
    const currentPassword = credentialsToRevoke[activeIndex].password;

    // we just rotate to a new password, essentially revoking old credentials
    await $rotatePassword(
      parameters.rotationMethod === LdapPasswordRotationMethod.TargetPrincipal ? currentPassword : undefined
    );

    return callback();
  };

  const rotateCredentials: TRotationFactoryRotateCredentials<TLdapPasswordRotationGeneratedCredentials> = async (
    _,
    callback,
    activeCredentials
  ) => {
    const credentials = await $rotatePassword(
      parameters.rotationMethod === LdapPasswordRotationMethod.TargetPrincipal ? activeCredentials.password : undefined
    );

    return callback(credentials);
  };

  const getSecretsPayload: TRotationFactoryGetSecretsPayload<TLdapPasswordRotationGeneratedCredentials> = (
    generatedCredentials
  ) => {
    const secrets = [
      {
        key: secretsMapping.dn,
        value: generatedCredentials.dn
      },
      {
        key: secretsMapping.password,
        value: generatedCredentials.password
      }
    ];

    return secrets;
  };

  const checkActiveCredentials: TRotationFactoryCheckActiveCredentials<
    TLdapPasswordRotationGeneratedCredentials
  > = async ({ dn: activeDn, password }) => {
    await $verifyCredentials({ dn: activeDn, password });
  };

  return {
    issueCredentials,
    revokeCredentials,
    rotateCredentials,
    getSecretsPayload,
    checkActiveCredentials
  };
};
