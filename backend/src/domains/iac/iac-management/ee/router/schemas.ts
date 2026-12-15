import { z } from "zod";

import { IAC_MANAGEMENT } from "@app/lib/api-docs";

import { IacEngine, IacProjectSettings } from "../models/iac-project-settings";
import { IacRun, IacRunKind, IacRunStatus, IacRunTrigger } from "../models/iac-run";
import { IacRunJob, IacRunJobStatus, IacRunJobType } from "../models/iac-run-job";
import { IacStateVersion } from "../models/iac-state-version";
import { IacVariableCategory } from "../models/iac-variable";
import { IacVcsConnection, IacVcsProvider, vcsSourceLinks } from "../models/iac-vcs-connection";
import { TIacVariableView } from "../services/variable/service";

export const IacStateLockSchema = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("run").describe(IAC_MANAGEMENT.LOCK.kind),
      runId: z.string().describe(IAC_MANAGEMENT.LOCK.runId),
      lockedAt: z.date().describe(IAC_MANAGEMENT.LOCK.lockedAt)
    }),
    z.object({
      kind: z.literal("user").describe(IAC_MANAGEMENT.LOCK.kind),
      userId: z.string().describe(IAC_MANAGEMENT.LOCK.userId),
      reason: z.string().describe(IAC_MANAGEMENT.LOCK.reason),
      lockedAt: z.date().describe(IAC_MANAGEMENT.LOCK.lockedAt)
    })
  ])
  .nullable()
  .describe(IAC_MANAGEMENT.LOCK.lock);

export const serializeLock = ({ lock }: IacProjectSettings): z.infer<typeof IacStateLockSchema> => {
  if (lock?.kind === "run") return { kind: "run", runId: lock.runId, lockedAt: lock.lockedAt };
  if (lock?.kind === "user") {
    return { kind: "user", userId: lock.userId, reason: lock.reason, lockedAt: lock.lockedAt };
  }
  return null;
};

export const IacSettingsSchema = z.object({
  projectId: z.string().describe(IAC_MANAGEMENT.SETTINGS.projectId),
  engine: z.nativeEnum(IacEngine).describe(IAC_MANAGEMENT.SETTINGS.engine),
  engineVersion: z.string().describe(IAC_MANAGEMENT.SETTINGS.engineVersion),
  customImage: z.string().nullable().describe(IAC_MANAGEMENT.SETTINGS.customImage),
  customCommand: z.string().nullable().describe(IAC_MANAGEMENT.SETTINGS.customCommand),
  workingDirectory: z.string().describe(IAC_MANAGEMENT.SETTINGS.workingDirectory),
  autoApply: z.boolean().describe(IAC_MANAGEMENT.SETTINGS.autoApply),
  gatewayId: z.string().nullable().describe(IAC_MANAGEMENT.SETTINGS.gatewayId),
  gatewayPoolId: z.string().nullable().describe(IAC_MANAGEMENT.SETTINGS.gatewayPoolId),
  currentStateVersionId: z.string().nullable().describe(IAC_MANAGEMENT.SETTINGS.currentStateVersionId),
  lock: IacStateLockSchema
});

export const serializeSettings = (projectSettings: IacProjectSettings): z.infer<typeof IacSettingsSchema> => {
  const record = projectSettings.toJSON();
  return {
    projectId: record.projectId,
    engine: record.engine,
    engineVersion: record.engineVersion,
    customImage: record.customImage,
    customCommand: record.customCommand,
    workingDirectory: record.workingDirectory,
    autoApply: record.autoApply,
    gatewayId: record.gatewayId,
    gatewayPoolId: record.gatewayPoolId,
    currentStateVersionId: record.currentStateVersionId,
    lock: serializeLock(projectSettings)
  };
};

export const IacVariableSchema = z.object({
  id: z.string().describe(IAC_MANAGEMENT.VARIABLE.id),
  projectId: z.string().describe(IAC_MANAGEMENT.VARIABLE.projectId),
  key: z.string().describe(IAC_MANAGEMENT.VARIABLE.key),
  category: z.nativeEnum(IacVariableCategory).describe(IAC_MANAGEMENT.VARIABLE.category),
  value: z.string().nullable().describe(IAC_MANAGEMENT.VARIABLE.responseValue),
  isSensitive: z.boolean().describe(IAC_MANAGEMENT.VARIABLE.isSensitive),
  isHcl: z.boolean().describe(IAC_MANAGEMENT.VARIABLE.isHcl),
  description: z.string().describe(IAC_MANAGEMENT.VARIABLE.description),
  updatedAt: z.date().describe(IAC_MANAGEMENT.VARIABLE.updatedAt)
});

export const serializeVariable = ({ variable, value }: TIacVariableView): z.infer<typeof IacVariableSchema> => {
  const { encryptedValue: _encryptedValue, ...record } = variable.toJSON();
  return { ...record, value };
};

export const IacRunSchema = z.object({
  id: z.string().describe(IAC_MANAGEMENT.RUN_RESPONSE.id),
  projectId: z.string().describe(IAC_MANAGEMENT.RUN_RESPONSE.projectId),
  status: z.nativeEnum(IacRunStatus).describe(IAC_MANAGEMENT.RUN_RESPONSE.status),
  kind: z.nativeEnum(IacRunKind).describe(IAC_MANAGEMENT.RUN_RESPONSE.kind),
  trigger: z.nativeEnum(IacRunTrigger).describe(IAC_MANAGEMENT.RUN_RESPONSE.trigger),
  message: z.string().describe(IAC_MANAGEMENT.RUN_RESPONSE.message),
  branch: z.string().describe(IAC_MANAGEMENT.RUN_RESPONSE.branch),
  commitSha: z.string().describe(IAC_MANAGEMENT.RUN_RESPONSE.commitSha),
  repository: z.string().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.repository),
  vcsProvider: z.nativeEnum(IacVcsProvider).nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.vcsProvider),
  links: z
    .object({
      commit: z.string().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.commitLink),
      branch: z.string().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.branchLink),
      pullRequest: z.string().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.pullRequestLink)
    })
    .nullable()
    .describe(IAC_MANAGEMENT.RUN_RESPONSE.links),
  pullRequestNumber: z.number().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.pullRequestNumber),
  createdByUserId: z.string().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.createdByUserId),
  confirmedByUserId: z.string().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.confirmedByUserId),
  autoApply: z.boolean().describe(IAC_MANAGEMENT.RUN_RESPONSE.autoApply),
  engine: z.nativeEnum(IacEngine).describe(IAC_MANAGEMENT.RUN_RESPONSE.engine),
  engineVersion: z.string().describe(IAC_MANAGEMENT.RUN_RESPONSE.engineVersion),
  workingDirectory: z.string().describe(IAC_MANAGEMENT.RUN_RESPONSE.workingDirectory),
  resourcesToAdd: z.number().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.resourcesToAdd),
  resourcesToChange: z.number().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.resourcesToChange),
  resourcesToDestroy: z.number().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.resourcesToDestroy),
  errorMessage: z.string().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.errorMessage),
  startedAt: z.date().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.startedAt),
  finishedAt: z.date().nullable().describe(IAC_MANAGEMENT.RUN_RESPONSE.finishedAt),
  createdAt: z.date().describe(IAC_MANAGEMENT.RUN_RESPONSE.createdAt)
});

export const serializeRun = (run: IacRun): z.infer<typeof IacRunSchema> => {
  const { customImage: _image, customCommand: _command, baseStateVersionId: _base, ...record } = run.toJSON();
  return { ...record, links: vcsSourceLinks({ ...record, provider: record.vcsProvider }) };
};

export const IacRunJobSchema = z.object({
  id: z.string().describe(IAC_MANAGEMENT.RUN_JOB.id),
  type: z.nativeEnum(IacRunJobType).describe(IAC_MANAGEMENT.RUN_JOB.type),
  status: z.nativeEnum(IacRunJobStatus).describe(IAC_MANAGEMENT.RUN_JOB.status),
  gatewayId: z.string().nullable().describe(IAC_MANAGEMENT.RUN_JOB.gatewayId),
  claimedAt: z.date().nullable().describe(IAC_MANAGEMENT.RUN_JOB.claimedAt),
  cancelRequestedAt: z.date().nullable().describe(IAC_MANAGEMENT.RUN_JOB.cancelRequestedAt),
  finishedAt: z.date().nullable().describe(IAC_MANAGEMENT.RUN_JOB.finishedAt),
  exitCode: z.number().nullable().describe(IAC_MANAGEMENT.RUN_JOB.exitCode),
  errorMessage: z.string().nullable().describe(IAC_MANAGEMENT.RUN_JOB.errorMessage),
  createdAt: z.date().describe(IAC_MANAGEMENT.RUN_JOB.createdAt)
});

export const serializeRunJob = (job: IacRunJob): z.infer<typeof IacRunJobSchema> => {
  const record = job.toJSON();
  return {
    id: record.id,
    type: record.type,
    status: record.status,
    gatewayId: record.gatewayId,
    claimedAt: record.claimedAt,
    cancelRequestedAt: record.cancelRequestedAt,
    finishedAt: record.finishedAt,
    exitCode: record.exitCode,
    errorMessage: record.errorMessage,
    createdAt: record.createdAt
  };
};

export const IacStateVersionSchema = z.object({
  id: z.string().describe(IAC_MANAGEMENT.STATE_VERSION.id),
  projectId: z.string().describe(IAC_MANAGEMENT.STATE_VERSION.projectId),
  version: z.number().describe(IAC_MANAGEMENT.STATE_VERSION.version),
  runId: z.string().nullable().describe(IAC_MANAGEMENT.STATE_VERSION.runId),
  createdByUserId: z.string().nullable().describe(IAC_MANAGEMENT.STATE_VERSION.createdByUserId),
  checksum: z.string().describe(IAC_MANAGEMENT.STATE_VERSION.checksum),
  lineage: z.string().describe(IAC_MANAGEMENT.STATE_VERSION.lineage),
  resourceCount: z.number().describe(IAC_MANAGEMENT.STATE_VERSION.resourceCount),
  sizeBytes: z.number().describe(IAC_MANAGEMENT.STATE_VERSION.sizeBytes),
  createdAt: z.date().describe(IAC_MANAGEMENT.STATE_VERSION.createdAt)
});

export const serializeStateVersion = (version: IacStateVersion): z.infer<typeof IacStateVersionSchema> =>
  version.toJSON();

export const IacStateSummarySchema = z.object({
  version: IacStateVersionSchema.describe(IAC_MANAGEMENT.STATE_SUMMARY.version),
  resources: z
    .object({
      address: z.string().describe(IAC_MANAGEMENT.STATE_SUMMARY.address),
      type: z.string().describe(IAC_MANAGEMENT.STATE_SUMMARY.type),
      name: z.string().describe(IAC_MANAGEMENT.STATE_SUMMARY.name),
      provider: z.string().describe(IAC_MANAGEMENT.STATE_SUMMARY.provider),
      module: z.string().describe(IAC_MANAGEMENT.STATE_SUMMARY.module),
      attributes: z.record(z.string()).describe(IAC_MANAGEMENT.STATE_SUMMARY.attributes)
    })
    .array()
    .describe(IAC_MANAGEMENT.STATE_SUMMARY.resources),
  outputs: z
    .object({
      name: z.string().describe(IAC_MANAGEMENT.STATE_SUMMARY.outputName),
      type: z.string().describe(IAC_MANAGEMENT.STATE_SUMMARY.outputType),
      value: z.string().describe(IAC_MANAGEMENT.STATE_SUMMARY.outputValue),
      sensitive: z.boolean().describe(IAC_MANAGEMENT.STATE_SUMMARY.outputSensitive)
    })
    .array()
    .describe(IAC_MANAGEMENT.STATE_SUMMARY.outputs)
});

export const IacVcsConnectionSchema = z.object({
  id: z.string().describe(IAC_MANAGEMENT.VCS_CONNECTION.id),
  projectId: z.string().describe(IAC_MANAGEMENT.VCS_CONNECTION.projectId),
  provider: z.nativeEnum(IacVcsProvider).describe(IAC_MANAGEMENT.VCS_CONNECTION.provider),
  appConnectionId: z.string().describe(IAC_MANAGEMENT.VCS_CONNECTION.appConnectionId),
  repository: z.string().describe(IAC_MANAGEMENT.VCS_CONNECTION.repository),
  branch: z.string().describe(IAC_MANAGEMENT.VCS_CONNECTION.branch),
  triggerPaths: z.string().array().describe(IAC_MANAGEMENT.VCS_CONNECTION.triggerPaths),
  speculativePlansEnabled: z.boolean().describe(IAC_MANAGEMENT.VCS_CONNECTION.speculativePlansEnabled),
  postPlanComments: z.boolean().describe(IAC_MANAGEMENT.VCS_CONNECTION.postPlanComments)
});

export const serializeVcsConnection = (connection: IacVcsConnection): z.infer<typeof IacVcsConnectionSchema> => {
  return connection.toJSON();
};
