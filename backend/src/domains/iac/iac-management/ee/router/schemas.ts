import { z } from "zod";

import { IacEngine, IacProjectSettings } from "../models/iac-project-settings";
import { IacRun, IacRunKind, IacRunStatus, IacRunTrigger } from "../models/iac-run";
import { IacRunJob, IacRunJobStatus, IacRunJobType } from "../models/iac-run-job";
import { IacStateVersion } from "../models/iac-state-version";
import { IacVariableCategory } from "../models/iac-variable";
import { IacVcsConnection, IacVcsProvider, vcsSourceLinks } from "../models/iac-vcs-connection";
import { TIacVariableView } from "../services/variable/service";

export const IacStateLockSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("run"), runId: z.string(), lockedAt: z.date() }),
    z.object({ kind: z.literal("user"), userId: z.string(), reason: z.string(), lockedAt: z.date() })
  ])
  .nullable();

export const serializeLock = ({ lock }: IacProjectSettings): z.infer<typeof IacStateLockSchema> => {
  if (lock?.kind === "run") return { kind: "run", runId: lock.runId, lockedAt: lock.lockedAt };
  if (lock?.kind === "user") {
    return { kind: "user", userId: lock.userId, reason: lock.reason, lockedAt: lock.lockedAt };
  }
  return null;
};

export const IacSettingsSchema = z.object({
  projectId: z.string(),
  engine: z.nativeEnum(IacEngine),
  engineVersion: z.string(),
  customImage: z.string().nullable(),
  customCommand: z.string().nullable(),
  workingDirectory: z.string(),
  autoApply: z.boolean(),
  gatewayId: z.string().nullable(),
  gatewayPoolId: z.string().nullable(),
  currentStateVersionId: z.string().nullable(),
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
  id: z.string(),
  projectId: z.string(),
  key: z.string(),
  category: z.nativeEnum(IacVariableCategory),
  // Null for a sensitive variable, whose value is never returned.
  value: z.string().nullable(),
  isSensitive: z.boolean(),
  isHcl: z.boolean(),
  description: z.string(),
  updatedAt: z.date()
});

export const serializeVariable = ({ variable, value }: TIacVariableView): z.infer<typeof IacVariableSchema> => {
  const { encryptedValue: _encryptedValue, ...record } = variable.toJSON();
  return { ...record, value };
};

export const IacRunSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  status: z.nativeEnum(IacRunStatus),
  kind: z.nativeEnum(IacRunKind),
  trigger: z.nativeEnum(IacRunTrigger),
  message: z.string(),
  branch: z.string(),
  commitSha: z.string(),
  repository: z.string().nullable(),
  vcsProvider: z.nativeEnum(IacVcsProvider).nullable(),
  links: z
    .object({
      commit: z.string().nullable(),
      branch: z.string().nullable(),
      pullRequest: z.string().nullable()
    })
    .nullable(),
  pullRequestNumber: z.number().nullable(),
  createdByUserId: z.string().nullable(),
  confirmedByUserId: z.string().nullable(),
  autoApply: z.boolean(),
  engine: z.nativeEnum(IacEngine),
  engineVersion: z.string(),
  workingDirectory: z.string(),
  resourcesToAdd: z.number().nullable(),
  resourcesToChange: z.number().nullable(),
  resourcesToDestroy: z.number().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.date().nullable(),
  finishedAt: z.date().nullable(),
  createdAt: z.date()
});

export const serializeRun = (run: IacRun): z.infer<typeof IacRunSchema> => {
  const { customImage: _image, customCommand: _command, baseStateVersionId: _base, ...record } = run.toJSON();
  return { ...record, links: vcsSourceLinks({ ...record, provider: record.vcsProvider }) };
};

export const IacRunJobSchema = z.object({
  id: z.string(),
  type: z.nativeEnum(IacRunJobType),
  status: z.nativeEnum(IacRunJobStatus),
  gatewayId: z.string().nullable(),
  claimedAt: z.date().nullable(),
  cancelRequestedAt: z.date().nullable(),
  finishedAt: z.date().nullable(),
  exitCode: z.number().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.date()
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
  id: z.string(),
  projectId: z.string(),
  version: z.number(),
  runId: z.string().nullable(),
  createdByUserId: z.string().nullable(),
  checksum: z.string(),
  lineage: z.string(),
  resourceCount: z.number(),
  sizeBytes: z.number(),
  createdAt: z.date()
});

export const serializeStateVersion = (version: IacStateVersion): z.infer<typeof IacStateVersionSchema> =>
  version.toJSON();

export const IacStateSummarySchema = z.object({
  version: IacStateVersionSchema,
  resources: z
    .object({
      address: z.string(),
      type: z.string(),
      name: z.string(),
      provider: z.string(),
      module: z.string(),
      attributes: z.record(z.string())
    })
    .array(),
  outputs: z.object({ name: z.string(), type: z.string(), value: z.string(), sensitive: z.boolean() }).array()
});

export const IacVcsConnectionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  provider: z.nativeEnum(IacVcsProvider),
  appConnectionId: z.string(),
  repository: z.string(),
  branch: z.string(),
  triggerPaths: z.string().array(),
  speculativePlansEnabled: z.boolean(),
  postPlanComments: z.boolean()
});

export const serializeVcsConnection = (connection: IacVcsConnection): z.infer<typeof IacVcsConnectionSchema> => {
  return connection.toJSON();
};
