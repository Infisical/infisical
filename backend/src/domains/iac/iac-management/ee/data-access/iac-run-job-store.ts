import { TableName } from "@app/db/schemas";
import { TIacRunJobs } from "@app/db/schemas/iac-run-jobs";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { IacRunJob, IacRunJobStatus, IacRunJobType } from "../models/iac-run-job";
import { TIacExecutorScope, TIacRunJobStore } from "../services/dependencies";

const toModel = (row: TIacRunJobs) =>
  IacRunJob.restore({
    id: row.id,
    runId: row.runId,
    projectId: row.projectId,
    stackId: row.stackId,
    type: row.type as IacRunJobType,
    status: row.status as IacRunJobStatus,
    isSpeculative: row.isSpeculative,
    gatewayId: row.gatewayId ?? null,
    tokenHash: row.tokenHash ?? null,
    claimedAt: row.claimedAt ?? null,
    leaseExpiresAt: row.leaseExpiresAt ?? null,
    cancelRequestedAt: row.cancelRequestedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    exitCode: row.exitCode ?? null,
    errorMessage: row.errorMessage ?? null,
    createdAt: row.createdAt
  });

export class IacRunJobStore implements TIacRunJobStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<IacRunJob | null> {
    try {
      const row = await this.connection.reader(options)(TableName.IacRunJob).where({ id }).first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: findById" });
    }
  }

  async findByIdForUpdate(id: string): Promise<IacRunJob | null> {
    try {
      const row = await this.connection.writer()(TableName.IacRunJob).where({ id }).forUpdate().first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: findByIdForUpdate" });
    }
  }

  async listByRunId(runId: string, options?: TReadOptions): Promise<IacRunJob[]> {
    try {
      const rows = await this.connection.reader(options)(TableName.IacRunJob).where({ runId }).orderBy("createdAt");
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: listByRunId" });
    }
  }

  // A job's row is updated whenever credentials are issued to it, so `updatedAt` is never before its last session began.
  async listIssuedSecrets(
    { stackId, since }: { stackId: string; since: Date },
    options?: TReadOptions
  ): Promise<{ jobId: string; encryptedSecrets: Buffer }[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.IacRunJob)
        .where({ stackId })
        .where("updatedAt", ">=", since)
        .whereNotNull("encryptedIssuedSecrets")
        .select("id", "encryptedIssuedSecrets");
      return rows.map((row) => ({ jobId: row.id, encryptedSecrets: row.encryptedIssuedSecrets as Buffer }));
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: listIssuedSecrets" });
    }
  }

  // Saves only while the job still holds `previous`, so two requests of one job cannot overwrite each other.
  async saveIssuedSecrets(jobId: string, encryptedSecrets: Buffer, previous: Buffer | null): Promise<boolean> {
    try {
      const query = this.connection.writer()(TableName.IacRunJob).where({ id: jobId });
      const updated = await (
        previous ? query.where({ encryptedIssuedSecrets: previous }) : query.whereNull("encryptedIssuedSecrets")
      ).update({ encryptedIssuedSecrets: encryptedSecrets });
      return updated > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: saveIssuedSecrets" });
    }
  }

  async clearIssuedSecretsBefore(stackId: string, before: Date): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.IacRunJob)
        .where({ stackId })
        .where("updatedAt", "<", before)
        .whereNotNull("encryptedIssuedSecrets")
        .update({ encryptedIssuedSecrets: null });
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: clearIssuedSecretsBefore" });
    }
  }

  async findClaimable({ gatewayId, gatewayPoolIds }: TIacExecutorScope, limit: number): Promise<IacRunJob[]> {
    try {
      const job = TableName.IacRunJob;
      const projectSettings = TableName.IacProjectSettings;
      const stack = TableName.IacStack;
      // Read from the primary: a job queued a moment ago must be claimable now, and a stale lock would hide it.
      const rows = await this.connection
        .writer()(job)
        .join(projectSettings, `${projectSettings}.projectId`, `${job}.projectId`)
        .join(stack, `${stack}.id`, `${job}.stackId`)
        .join(TableName.Project, `${TableName.Project}.id`, `${job}.projectId`)
        .where(`${job}.status`, IacRunJobStatus.Queued)
        // A deleted project keeps its rows until cleanup, and nobody can open it to stop a run.
        .whereNull(`${TableName.Project}.deleteAfter`)
        .andWhere((qb) => {
          void qb.where(`${projectSettings}.gatewayId`, gatewayId);
          if (gatewayPoolIds.length) void qb.orWhereIn(`${projectSettings}.gatewayPoolId`, gatewayPoolIds);
        })
        // Speculative plans ignore the stack's lock. Everything else waits until the lock is free or is its run's.
        .andWhere((qb) => {
          void qb
            .where(`${job}.isSpeculative`, true)
            .orWhereNull(`${stack}.lockId`)
            .orWhereRaw(`??.?? = ??.??`, [stack, "lockedByRunId", job, "runId"]);
        })
        // Speculative plans last: a backlog of pull request plans must not keep a gateway from an apply that holds
        // its stack's lock while it waits.
        .orderBy([
          { column: `${job}.isSpeculative`, order: "asc" },
          { column: `${job}.createdAt`, order: "asc" },
          { column: `${job}.id`, order: "asc" }
        ])
        .limit(limit)
        .select<TIacRunJobs[]>(`${job}.*`);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: findClaimable" });
    }
  }

  async findWithExpiredLease(now: Date, limit: number): Promise<IacRunJob[]> {
    try {
      const rows = await this.connection
        .writer()(TableName.IacRunJob)
        .where({ status: IacRunJobStatus.Running })
        .andWhere("leaseExpiresAt", "<=", now)
        .orderBy("leaseExpiresAt")
        .limit(limit);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: findWithExpiredLease" });
    }
  }

  async insert(job: IacRunJob): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacRunJob).insert(job.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: insert" });
    }
  }

  async renewLease(job: IacRunJob, now: Date): Promise<IacRunJob | null> {
    try {
      const { id, tokenHash, leaseExpiresAt, cancelRequestedAt } = job.toJSON();
      const stillHeld = () =>
        this.connection
          .writer()(TableName.IacRunJob)
          .where({ id, tokenHash, status: IacRunJobStatus.Running })
          .andWhere("leaseExpiresAt", ">", now);
      // Only ever added: the time of an earlier request decides whether the run was canceled or timed out.
      if (cancelRequestedAt) await stillHeld().whereNull("cancelRequestedAt").update({ cancelRequestedAt });
      const [row] = await stillHeld().update({ leaseExpiresAt }).returning("*");
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: renewLease" });
    }
  }

  async save(job: IacRunJob): Promise<void> {
    try {
      const { id, runId, projectId, stackId, createdAt, ...changes } = job.toJSON();
      await this.connection.writer()(TableName.IacRunJob).where({ id }).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunJob: save" });
    }
  }
}
