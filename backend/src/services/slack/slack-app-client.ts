import { WebClient } from "@slack/web-api";

import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { TSlackIntegrationDALFactory } from "./slack-integration-dal";

const SLACK_HTTP_TIMEOUT = 7 * 1000;

export const createSlackAppClient = async (
  {
    slackIntegrationDAL,
    kmsDataKeyService
  }: {
    slackIntegrationDAL: Pick<TSlackIntegrationDALFactory, "findByIdWithWorkflowIntegrationDetails">;
    kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  },
  orgId: string,
  workflowIntegrationId: string
) => {
  const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(workflowIntegrationId);
  if (!slackIntegration || slackIntegration.orgId !== orgId) return null;

  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });
  const botToken = decryptor({ cipherTextBlob: slackIntegration.encryptedBotAccessToken }).toString("utf8");

  // The SDK's default retry policy waits up to half an hour, which would stall the caller.
  return new WebClient(botToken, {
    timeout: SLACK_HTTP_TIMEOUT,
    retryConfig: { retries: 2, maxRetryTime: SLACK_HTTP_TIMEOUT },
    rejectRateLimitedCalls: true
  });
};
