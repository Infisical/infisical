import { TableName } from "@app/db/schemas";
import { TIacRuns } from "@app/db/schemas/iac-runs";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { IacRun, IacRunKind, IacRunStatus, IacRunTrigger } from "../models/iac-run";
import { IacRunJobStatus } from "../models/iac-run-job";
import { IacEngine } from "../models/iac-stack";
import { IacVcsProvider } from "../models/iac-vcs-connection";
import { TIacRunPlan, TIacRunStore, TIacStackRef } from "../services/dependencies";

const ACTIVE_STATUSES = [
  IacRunStatus.Pending,
  IacRunStatus.Planning,
  IacRunStatus.NeedsConfirmation,
  IacRunStatus.Applying
];

// Everything but the plan blobs, which are only read when asked for.
const COLUMNS = [
  "id",
  "projectId",
  "stackId",
  "status",
  "kind",
  "trigger",
  "message",
  "branch",
  "commitSha",
  "repository",
  "vcsProvider",
  "pullRequestNumber",
  "createdByUserId",
  "confirmedByUserId",
  "autoApply",
  "engine",
  "engineVersion",
  "customImage",
  "customCommand",
  "workingDirectory",
  "baseStateVersionId",
  "resourcesToAdd",
  "resourcesToChange",
  "resourcesToDestroy",
  "errorMessage",
  "startedAt",
  "finishedAt",
  "createdAt"
] as const;

type TRunRow = Pick<TIacRuns, (typeof COLUMNS)[number]>;

const toModel = (row: TRunRow) =>
  IacRun.restore({
    id: row.id,
    projectId: row.projectId,
    stackId: row.stackId,
    status: row.status as IacRunStatus,
    kind: row.kind as IacRunKind,
    trigger: row.trigger as IacRunTrigger,
    message: row.message,
    branch: row.branch,
    commitSha: row.commitSha,
    repository: row.repository ?? null,
    vcsProvider: (row.vcsProvider as IacVcsProvider | null | undefined) ?? null,
    pullRequestNumber: row.pullRequestNumber ?? null,
    createdByUserId: row.createdByUserId ?? null,
    confirmedByUserId: row.confirmedByUserId ?? null,
    autoApply: row.autoApply,
    engine: row.engine as IacEngine,
    engineVersion: row.engineVersion,
    customImage: row.customImage ?? null,
    customCommand: row.customCommand ?? null,
    workingDirectory: row.workingDirectory,
    baseStateVersionId: row.baseStateVersionId ?? null,
    resourcesToAdd: row.resourcesToAdd ?? null,
    resourcesToChange: row.resourcesToChange ?? null,
    resourcesToDestroy: row.resourcesToDestroy ?? null,
    errorMessage: row.errorMessage ?? null,
    startedAt: row.startedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    createdAt: row.createdAt
  });

export class IacRunStore implements TIacRunStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById({ projectId, stackId }: TIacStackRef, id: string, options?: TReadOptions): Promise<IacRun | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.IacRun)
        .where({ projectId, stackId, id })
        .first<TRunRow>(...COLUMNS);
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: findById" });
    }
  }

  async list(
    {
      projectId,
      stackId,
      statuses,
      limit,
      offset
    }: TIacStackRef & { statuses?: IacRunStatus[]; limit: number; offset: number },
    options?: TReadOptions
  ): Promise<{ runs: IacRun[]; totalCount: number }> {
    try {
      const reader = this.connection.reader(options);
      const base = () => {
        const query = reader(TableName.IacRun).where({ projectId, stackId });
        if (statuses?.length) void query.whereIn("status", statuses);
        return query;
      };
      const [rows, [count]] = await Promise.all([
        base()
          .orderBy([
            { column: "createdAt", order: "desc" },
            { column: "id", order: "desc" }
          ])
          .limit(limit)
          .offset(offset)
          .select<TRunRow[]>(...COLUMNS),
        base().count<{ count: string }[]>("* as count")
      ]);
      return { runs: rows.map(toModel), totalCount: Number(count.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: list" });
    }
  }

  async listLatestByProjectId(projectId: string, options?: TReadOptions): Promise<IacRun[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.IacRun)
        .where({ projectId })
        .distinctOn("stackId")
        .orderBy([{ column: "stackId" }, { column: "createdAt", order: "desc" }, { column: "id", order: "desc" }])
        .select<TRunRow[]>(...COLUMNS);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: listLatestByProjectId" });
    }
  }

  async listLatestForCommit(
    { projectId, commitSha }: { projectId: string; commitSha: string },
    options?: TReadOptions
  ): Promise<IacRun[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.IacRun)
        .where({ projectId, commitSha })
        .whereNot({ trigger: IacRunTrigger.Manual })
        .distinctOn("stackId", "trigger")
        .orderBy([
          { column: "stackId" },
          { column: "trigger" },
          { column: "createdAt", order: "desc" },
          { column: "id", order: "desc" }
        ])
        .select<TRunRow[]>(...COLUMNS);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: listLatestForCommit" });
    }
  }

  async findLastApplied({ projectId, stackId }: TIacStackRef, options?: TReadOptions): Promise<IacRun | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.IacRun)
        .where({ projectId, stackId, status: IacRunStatus.Applied })
        .orderBy("finishedAt", "desc")
        .first<TRunRow>(...COLUMNS);
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: findLastApplied" });
    }
  }

  async countActive({ stackId, isPullRequest }: { stackId: string; isPullRequest?: boolean }): Promise<number> {
    try {
      const query = this.connection.writer()(TableName.IacRun).where({ stackId }).whereIn("status", ACTIVE_STATUSES);
      if (isPullRequest === undefined) {
        const [row] = await query.count<{ count: string }[]>("* as count");
        return Number(row.count);
      }
      if (isPullRequest) {
        // A plan replaced by a newer commit is stopping, not queued work, so it does not hold up its replacement.
        const db = this.connection.writer();
        void query
          .where({ trigger: IacRunTrigger.PullRequest })
          .whereNotExists(
            db(TableName.IacRunJob)
              .whereRaw("??.?? = ??.??", [TableName.IacRunJob, "runId", TableName.IacRun, "id"])
              .where({ status: IacRunJobStatus.Running })
              .whereNotNull("cancelRequestedAt")
          );
      } else void query.whereNot({ trigger: IacRunTrigger.PullRequest });
      const [row] = await query.count<{ count: string }[]>("* as count");
      return Number(row.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: countActive" });
    }
  }

  async listActiveForPullRequest({
    stackId,
    pullRequestNumber
  }: {
    stackId: string;
    pullRequestNumber: number;
  }): Promise<IacRun[]> {
    try {
      const rows = await this.connection
        .writer()(TableName.IacRun)
        .where({ stackId, trigger: IacRunTrigger.PullRequest, pullRequestNumber })
        .whereIn("status", ACTIVE_STATUSES)
        .select<TRunRow[]>(...COLUMNS);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: listActiveForPullRequest" });
    }
  }

  async findActiveForCommit({
    stackId,
    trigger,
    commitSha
  }: {
    stackId: string;
    trigger: IacRunTrigger;
    commitSha: string;
  }): Promise<IacRun | null> {
    try {
      const row = await this.connection
        .writer()(TableName.IacRun)
        .where({ stackId, trigger, commitSha })
        .whereIn("status", ACTIVE_STATUSES)
        .first<TRunRow>(...COLUMNS);
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: findActiveForCommit" });
    }
  }

  async insert(run: IacRun): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacRun).insert(run.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: insert" });
    }
  }

  async save(run: IacRun): Promise<void> {
    try {
      const { id, projectId, stackId, createdAt, ...changes } = run.toJSON();
      await this.connection.writer()(TableName.IacRun).where({ id }).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: save" });
    }
  }

  async savePlan(runId: string, plan: TIacRunPlan): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacRun).where({ id: runId }).update(plan);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: savePlan" });
    }
  }

  async findPlan(runId: string, options?: TReadOptions): Promise<TIacRunPlan | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.IacRun)
        .where({ id: runId })
        .first("encryptedPlanFile", "encryptedPlanReview");
      if (!row?.encryptedPlanFile || !row.encryptedPlanReview) return null;
      return { encryptedPlanFile: row.encryptedPlanFile, encryptedPlanReview: row.encryptedPlanReview };
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: findPlan" });
    }
  }

  async findPlanReview(runId: string, options?: TReadOptions): Promise<Buffer | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.IacRun)
        .where({ id: runId })
        .first("encryptedPlanReview");
      return row?.encryptedPlanReview ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: findPlanReview" });
    }
  }

  async hasPlan(runId: string): Promise<boolean> {
    try {
      const row = await this.connection
        .writer()(TableName.IacRun)
        .where({ id: runId })
        .whereNotNull("encryptedPlanFile")
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRun: hasPlan" });
    }
  }
}
