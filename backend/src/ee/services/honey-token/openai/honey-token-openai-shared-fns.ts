import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnection } from "@app/services/app-connection/app-connection-fns";
import { TAppConnection } from "@app/services/app-connection/app-connection-types";
import {
  createOpenAIAdminClient,
  getOpenAIErrorMessage,
  getOpenAIErrorStatus,
  isOpenAIAuthError,
  isOpenAIProjectArchivedError,
  TOpenAIAdminClient
} from "@app/services/app-connection/openai";

const LOCKDOWN_ATTEMPTS = 5;

// The lockdown sends one request per model's rate limit, too slow for a request to wait on. A decoy key's own $1
// spend limit covers the moments before it finishes, and every poll of the project runs it again.
export const queueOpenAIHoneyTokenProjectLockdown = (
  queueService: Pick<TQueueServiceFactory, "queue">,
  payload: { orgId: string; connectionId: string; projectId: string }
) =>
  queueService.queue(QueueName.HoneyTokenOpenAI, QueueJobs.HoneyTokenOpenAILockdown, payload, {
    jobId: `honey-token-openai-lockdown-${payload.projectId}`,
    attempts: LOCKDOWN_ATTEMPTS,
    backoff: { type: "exponential", delay: 30_000 },
    removeOnComplete: true,
    removeOnFail: true
  });

export const getOpenAIHoneyTokenClient = (appConnection: TAppConnection) => {
  if (appConnection.app !== AppConnection.OpenAI) {
    throw new BadRequestError({ message: "OpenAI honey tokens need an OpenAI app connection" });
  }
  return createOpenAIAdminClient(appConnection);
};

export const loadOpenAIHoneyTokenConnection = async ({
  connectionId,
  appConnectionDAL,
  kmsDataKeyService
}: {
  connectionId: string;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
}) => {
  const rawConnection = await appConnectionDAL.findById(connectionId);
  return rawConnection ? decryptAppConnection(rawConnection, kmsDataKeyService) : null;
};

// archived means every decoy key in the project is dead: OpenAI refuses an archived project's keys.
export type TOpenAIHoneyTokenProjectCheck = { healthy: true } | { healthy: false; archived: boolean; reason: string };

// Reads the project through the admin API only: any request made with a decoy key would set its last_used_at
// and spend the only signal it can ever give. Problems an admin has to fix come back as unhealthy; anything else
// (a network error, an OpenAI outage) is thrown so the caller retries.
export const checkOpenAIHoneyTokenProject = async ({
  client,
  projectId
}: {
  client: TOpenAIAdminClient;
  projectId: string;
}): Promise<TOpenAIHoneyTokenProjectCheck> => {
  const archived = {
    healthy: false as const,
    archived: true,
    reason: `The OpenAI project '${projectId}' was archived in OpenAI, so its decoy keys no longer work. Revoke these honey tokens and create new ones in another honey token project.`
  };

  try {
    const project = await client.getProject(projectId);
    if (project.status === "archived" || project.archived_at) return archived;
    return { healthy: true };
  } catch (error) {
    if (isOpenAIProjectArchivedError(error)) return archived;
    if (isOpenAIAuthError(error)) {
      return {
        healthy: false,
        archived: false,
        reason: `OpenAI rejected the connection's admin API key (${getOpenAIErrorMessage(error)}). Update the OpenAI app connection with a valid admin API key.`
      };
    }
    const status = getOpenAIErrorStatus(error);
    if (status === 404) {
      return {
        healthy: false,
        archived: false,
        reason: `The OpenAI project '${projectId}' was not found with this connection's admin API key. Check that the connection still belongs to the OpenAI organization that holds the project.`
      };
    }
    if (status && status >= 400 && status < 500 && status !== 429) {
      return {
        healthy: false,
        archived: false,
        reason: `Infisical could not read the OpenAI project '${projectId}': ${getOpenAIErrorMessage(error)}`
      };
    }
    throw error;
  }
};
