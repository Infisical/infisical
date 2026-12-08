import { InstallProvider } from "@slack/oauth";

import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

import { TAlertChannelDALFactory } from "../alert/alert-channel-dal";
import { TWorkflowIntegrationDALFactory } from "../workflow-integration/workflow-integration-dal";
import { WorkflowIntegration } from "../workflow-integration/workflow-integration-types";
import { fetchSlackChannels } from "./slack-fns";
import { TSlackIntegrationDALFactory } from "./slack-integration-dal";
import { isReturnPathInOrg, SLACK_CHANNEL_BOT_SCOPES, SLACK_DIRECT_MESSAGE_BOT_SCOPES } from "./slack-scopes";
import {
  TCompleteSlackIntegrationDTO,
  TDeleteSlackIntegrationDTO,
  TGetReinstallUrlDTO,
  TGetSlackInstallUrlDTO,
  TGetSlackIntegrationByIdDTO,
  TGetSlackIntegrationByOrgDTO,
  TGetSlackIntegrationChannelsDTO,
  TReinstallSlackIntegrationDTO,
  TUpdateSlackIntegrationDTO
} from "./slack-types";

type TSlackServiceFactoryDep = {
  slackIntegrationDAL: Pick<
    TSlackIntegrationDALFactory,
    | "deleteById"
    | "updateById"
    | "create"
    | "findByIdWithWorkflowIntegrationDetails"
    | "findWithWorkflowIntegrationDetails"
  >;
  orgPermissionService: TOrgPermissionService;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  workflowIntegrationDAL: Pick<TWorkflowIntegrationDALFactory, "transaction" | "create" | "updateById" | "deleteById">;
  alertChannelDAL: Pick<TAlertChannelDALFactory, "countAlertsByWorkflowIntegrationId">;
};

export type TSlackServiceFactory = ReturnType<typeof slackServiceFactory>;

export const slackServiceFactory = ({
  orgPermissionService,
  slackIntegrationDAL,
  kmsDataKeyService,
  instanceConfigService,
  workflowIntegrationDAL,
  alertChannelDAL
}: TSlackServiceFactoryDep) => {
  const completeSlackIntegration = async ({
    orgId,
    slug,
    description,
    teamId,
    teamName,
    slackUserId,
    slackAppId,
    botAccessToken,
    slackBotId,
    slackBotUserId,
    botScopes
  }: TCompleteSlackIntegrationDTO) => {
    const { encryptor: orgDataKeyEncryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      orgId,
      type: KmsDataKey.Organization
    });

    const { cipherTextBlob: encryptedBotAccessToken } = orgDataKeyEncryptor({
      plainText: Buffer.from(botAccessToken, "utf8")
    });

    await workflowIntegrationDAL.transaction(async (tx) => {
      const workflowIntegration = await workflowIntegrationDAL.create(
        {
          description,
          orgId,
          slug,
          integration: WorkflowIntegration.SLACK
        },
        tx
      );

      await slackIntegrationDAL.create(
        {
          // @ts-expect-error id is kept as fixed because it is always equal to the workflow integration ID
          id: workflowIntegration.id,
          teamId,
          teamName,
          slackUserId,
          slackAppId,
          slackBotId,
          slackBotUserId,
          botScopes,
          encryptedBotAccessToken
        },
        tx
      );
    });
  };

  const reinstallSlackIntegration = async ({
    id,
    teamId,
    teamName,
    slackUserId,
    slackAppId,
    botAccessToken,
    slackBotId,
    slackBotUserId,
    botScopes
  }: TReinstallSlackIntegrationDTO) => {
    const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(id);

    if (!slackIntegration) {
      throw new NotFoundError({
        message: `Slack integration with ID ${id} not found`
      });
    }

    const { encryptor: orgDataKeyEncryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      orgId: slackIntegration.orgId,
      type: KmsDataKey.Organization
    });

    const { cipherTextBlob: encryptedBotAccessToken } = orgDataKeyEncryptor({
      plainText: Buffer.from(botAccessToken, "utf8")
    });

    await slackIntegrationDAL.updateById(id, {
      teamId,
      teamName,
      slackUserId,
      slackAppId,
      slackBotId,
      slackBotUserId,
      botScopes,
      encryptedBotAccessToken
    });
  };

  const getSlackInstaller = async () => {
    const appCfg = getConfig();
    const { clientId: slackClientId, clientSecret: slackClientSecret } =
      await instanceConfigService.getSlackCredentials();

    if (!slackClientId || !slackClientSecret) {
      throw new BadRequestError({
        message: `Invalid Slack configuration. ${
          appCfg.isCloud
            ? "Please contact the Infisical team."
            : "Contact your instance admin to setup Slack integration in the Admin settings. Your configuration is missing Slack client ID and secret."
        }`
      });
    }

    return new InstallProvider({
      clientId: slackClientId,
      clientSecret: slackClientSecret,
      stateSecret: appCfg.AUTH_SECRET,
      legacyStateVerification: true,
      installationStore: {
        storeInstallation: async (installation) => {
          if (installation.isEnterpriseInstall && installation.enterprise?.id) {
            throw new BadRequestError({
              message: "Enterprise not yet supported"
            });
          }

          const metadata = JSON.parse(installation.metadata || "") as {
            id?: string;
            orgId: string;
            slug: string;
            description?: string;
          };

          if (metadata.id) {
            return reinstallSlackIntegration({
              id: metadata.id,
              teamId: installation.team?.id || "",
              teamName: installation.team?.name || "",
              slackUserId: installation.user.id,
              slackAppId: installation.appId || "",
              botAccessToken: installation.bot?.token || "",
              slackBotId: installation.bot?.id || "",
              slackBotUserId: installation.bot?.userId || "",
              botScopes: installation.bot?.scopes ?? []
            });
          }

          return completeSlackIntegration({
            orgId: metadata.orgId,
            slug: metadata.slug,
            description: metadata.description,
            teamId: installation.team?.id || "",
            teamName: installation.team?.name || "",
            slackUserId: installation.user.id,
            slackAppId: installation.appId || "",
            botAccessToken: installation.bot?.token || "",
            slackBotId: installation.bot?.id || "",
            slackBotUserId: installation.bot?.userId || "",
            botScopes: installation.bot?.scopes ?? []
          });
        },
        // for our use-case we don't need to implement this because this will only be used
        // when listening for events from slack
        fetchInstallation: () => {
          return {} as never;
        },
        // for our use-case we don't need to implement this yet
        deleteInstallation: () => {
          return {} as never;
        }
      }
    });
  };

  // Requesting scopes the Slack app lacks fails the install; the signing secret marks an app updated for DMs.
  const isDirectMessagingConfigured = async () =>
    Boolean((await instanceConfigService.getSlackCredentials()).signingSecret);

  const $requestedScopes = async () =>
    (await isDirectMessagingConfigured())
      ? [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES]
      : SLACK_CHANNEL_BOT_SCOPES;

  const getInstallUrl = async ({ actor, slug, description }: TGetSlackInstallUrlDTO) => {
    const appCfg = getConfig();

    const permission = await orgPermissionService.getOrgPermission({ actor });

    permission.assert({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.Settings });

    const installer = await getSlackInstaller();
    const url = await installer.generateInstallUrl({
      scopes: await $requestedScopes(),
      metadata: JSON.stringify({
        slug,
        description,
        orgId: actor.org.id
      }),
      redirectUri: `${appCfg.SITE_URL}/api/v1/workflow-integrations/slack/oauth_redirect`
    });

    return url;
  };

  const getReinstallUrl = async ({ actor, id, returnTo }: TGetReinstallUrlDTO) => {
    const appCfg = getConfig();
    const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(id);

    if (!slackIntegration) {
      throw new NotFoundError({
        message: `Slack integration with ID ${id} not found`
      });
    }

    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: slackIntegration.orgId });

    permission.assert({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.Settings });

    const installer = await getSlackInstaller();
    const url = await installer.generateInstallUrl({
      scopes: await $requestedScopes(),
      metadata: JSON.stringify({
        id,
        orgId: slackIntegration.orgId,
        returnTo: isReturnPathInOrg(slackIntegration.orgId, returnTo) ? returnTo : undefined
      }),
      redirectUri: `${appCfg.SITE_URL}/api/v1/workflow-integrations/slack/oauth_redirect`
    });

    return url;
  };

  const getSlackIntegrationsByOrg = async ({ actor }: TGetSlackIntegrationByOrgDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });

    permission.assert({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.Settings });

    const slackIntegrations = await slackIntegrationDAL.findWithWorkflowIntegrationDetails({
      orgId: actor.org.id
    });

    return slackIntegrations;
  };

  const getSlackIntegrationById = async ({ actor, id }: TGetSlackIntegrationByIdDTO) => {
    const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(id);
    if (!slackIntegration) {
      throw new NotFoundError({
        message: "Slack integration not found."
      });
    }

    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: slackIntegration.orgId });

    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.Settings });

    return slackIntegration;
  };

  const getSlackIntegrationChannels = async ({ actor, id }: TGetSlackIntegrationChannelsDTO) => {
    const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(id);
    if (!slackIntegration) {
      throw new NotFoundError({
        message: `Slack integration with ID ${id} not found`
      });
    }

    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: slackIntegration.orgId });

    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.Settings });

    const { decryptor: orgDataKeyDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      orgId: slackIntegration.orgId,
      type: KmsDataKey.Organization
    });

    const botKey = orgDataKeyDecryptor({
      cipherTextBlob: slackIntegration.encryptedBotAccessToken
    }).toString("utf8");

    return fetchSlackChannels(botKey);
  };

  const updateSlackIntegration = async ({ actor, id, slug, description }: TUpdateSlackIntegrationDTO) => {
    const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(id);
    if (!slackIntegration) {
      throw new NotFoundError({
        message: `Slack integration with ID ${id} not found`
      });
    }

    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: slackIntegration.orgId });

    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Settings });

    return workflowIntegrationDAL.transaction(async (tx) => {
      await workflowIntegrationDAL.updateById(
        slackIntegration.id,
        {
          slug,
          description
        },
        tx
      );

      const updatedIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(
        slackIntegration.id,
        tx
      );

      return updatedIntegration!;
    });
  };

  const getSlackIntegrationAlertCount = async ({ actor, id }: TGetSlackIntegrationChannelsDTO) => {
    const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(id);
    if (!slackIntegration) {
      throw new NotFoundError({
        message: `Slack integration with ID ${id} not found`
      });
    }

    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: slackIntegration.orgId });

    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.Settings });

    return alertChannelDAL.countAlertsByWorkflowIntegrationId(id);
  };

  const deleteSlackIntegration = async ({ actor, id }: TDeleteSlackIntegrationDTO) => {
    const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(id);
    if (!slackIntegration) {
      throw new NotFoundError({
        message: `Slack integration with ID ${id} not found`
      });
    }

    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: slackIntegration.orgId });

    permission.assert({ action: OrgPermissionActions.Delete, subject: OrgPermissionSubjects.Settings });

    await workflowIntegrationDAL.deleteById(id);

    return slackIntegration;
  };

  return {
    getInstallUrl,
    getReinstallUrl,
    getSlackIntegrationsByOrg,
    getSlackIntegrationById,
    completeSlackIntegration,
    getSlackInstaller,
    updateSlackIntegration,
    deleteSlackIntegration,
    getSlackIntegrationChannels,
    getSlackIntegrationAlertCount,
    isDirectMessagingConfigured
  };
};
