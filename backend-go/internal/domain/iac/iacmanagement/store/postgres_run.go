package store

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var activeRunStatuses = []string{
	string(models.RunStatusPending), string(models.RunStatusPlanning),
	string(models.RunStatusNeedsConfirmation), string(models.RunStatusApplying),
}

type runPG struct{ conn pgtx.Conn }

type runRow struct {
	ID                 string     `db:"id"`
	ProjectID          string     `db:"projectId"`
	StackID            string     `db:"stackId"`
	Status             string     `db:"status"`
	Kind               string     `db:"kind"`
	Trigger            string     `db:"trigger"`
	Message            string     `db:"message"`
	Branch             string     `db:"branch"`
	CommitSha          string     `db:"commitSha"`
	Repository         *string    `db:"repository"`
	VcsProvider        *string    `db:"vcsProvider"`
	PullRequestNumber  *int       `db:"pullRequestNumber"`
	CreatedByUserID    *string    `db:"createdByUserId"`
	ConfirmedByUserID  *string    `db:"confirmedByUserId"`
	AutoApply          bool       `db:"autoApply"`
	Engine             string     `db:"engine"`
	EngineVersion      string     `db:"engineVersion"`
	CustomImage        *string    `db:"customImage"`
	CustomCommand      *string    `db:"customCommand"`
	WorkingDirectory   string     `db:"workingDirectory"`
	BaseStateVersionID *string    `db:"baseStateVersionId"`
	ResourcesToAdd     *int       `db:"resourcesToAdd"`
	ResourcesToChange  *int       `db:"resourcesToChange"`
	ResourcesToDestroy *int       `db:"resourcesToDestroy"`
	ErrorMessage       *string    `db:"errorMessage"`
	StartedAt          *time.Time `db:"startedAt"`
	FinishedAt         *time.Time `db:"finishedAt"`
	CreatedAt          time.Time  `db:"createdAt"`
}

const runColumns = `id::text AS id, "projectId", "stackId"::text AS "stackId", status, kind, trigger, message, branch,
	"commitSha", repository, "vcsProvider", "pullRequestNumber", "createdByUserId"::text AS "createdByUserId",
	"confirmedByUserId"::text AS "confirmedByUserId", "autoApply", engine, "engineVersion", "customImage",
	"customCommand", "workingDirectory", "baseStateVersionId"::text AS "baseStateVersionId", "resourcesToAdd",
	"resourcesToChange", "resourcesToDestroy", "errorMessage", "startedAt", "finishedAt", "createdAt"`

func (r *runRow) model() *models.Run {
	var provider *models.VcsProvider
	if r.VcsProvider != nil {
		p := models.VcsProvider(*r.VcsProvider)
		provider = &p
	}
	return models.RestoreRun(models.RunRecord{
		ID: r.ID, ProjectID: r.ProjectID, StackID: r.StackID, Status: models.RunStatus(r.Status),
		Kind: models.RunKind(r.Kind), Trigger: models.RunTrigger(r.Trigger), Message: r.Message, Branch: r.Branch,
		CommitSha: r.CommitSha, Repository: r.Repository, VcsProvider: provider, PullRequestNumber: r.PullRequestNumber,
		CreatedByUserID: r.CreatedByUserID, ConfirmedByUserID: r.ConfirmedByUserID, AutoApply: r.AutoApply,
		Engine: models.Engine(r.Engine), EngineVersion: r.EngineVersion, CustomImage: r.CustomImage,
		CustomCommand: r.CustomCommand, WorkingDir: r.WorkingDirectory, BaseStateVersionID: r.BaseStateVersionID,
		ResourcesToAdd: r.ResourcesToAdd, ResourcesToChange: r.ResourcesToChange, ResourcesToDestroy: r.ResourcesToDestroy,
		ErrorMessage: r.ErrorMessage, StartedAt: r.StartedAt, FinishedAt: r.FinishedAt, CreatedAt: r.CreatedAt,
	})
}

func runArgs(run *models.Run) pgx.NamedArgs {
	rec := run.Record()
	var provider *string
	if rec.VcsProvider != nil {
		p := string(*rec.VcsProvider)
		provider = &p
	}
	return pgx.NamedArgs{
		"id": rec.ID, "projectId": rec.ProjectID, "stackId": rec.StackID, "status": string(rec.Status),
		"kind": string(rec.Kind), "trigger": string(rec.Trigger), "message": rec.Message, "branch": rec.Branch,
		"commitSha": rec.CommitSha, "repository": rec.Repository, "vcsProvider": provider,
		"pullRequestNumber": rec.PullRequestNumber, "createdByUserId": rec.CreatedByUserID,
		"confirmedByUserId": rec.ConfirmedByUserID, "autoApply": rec.AutoApply, "engine": string(rec.Engine),
		"engineVersion": rec.EngineVersion, "customImage": rec.CustomImage, "customCommand": rec.CustomCommand,
		"workingDirectory": rec.WorkingDir, "baseStateVersionId": rec.BaseStateVersionID,
		"resourcesToAdd": rec.ResourcesToAdd, "resourcesToChange": rec.ResourcesToChange,
		"resourcesToDestroy": rec.ResourcesToDestroy, "errorMessage": rec.ErrorMessage, "startedAt": rec.StartedAt,
		"finishedAt": rec.FinishedAt, "createdAt": rec.CreatedAt,
	}
}

func (s runPG) FindByID(ctx context.Context, ref StackRef, id string) (*models.Run, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+runColumns+` FROM iac_runs
		WHERE "projectId" = @projectId AND "stackId"::text = @stackId AND id::text = @id`,
		pgx.NamedArgs{"projectId": ref.ProjectID, "stackId": ref.StackID, "id": id})
	return first(rows, err, "iac.Run.FindByID", (*runRow).model)
}

func (s runPG) List(ctx context.Context, in RunListInput) ([]*models.Run, int, error) {
	statuses := make([]string, len(in.Statuses))
	for i, st := range in.Statuses {
		statuses[i] = string(st)
	}
	args := pgx.NamedArgs{"projectId": in.ProjectID, "stackId": in.StackID, "statuses": statuses,
		"limit": in.Limit, "offset": in.Offset}
	const filter = `"projectId" = @projectId AND "stackId"::text = @stackId
		AND (cardinality(@statuses::text[]) = 0 OR status = ANY(@statuses::text[]))`
	reader := s.conn.Reader(pgtx.Replica)
	rows, err := reader.Query(ctx, `SELECT `+runColumns+` FROM iac_runs WHERE `+filter+`
		ORDER BY "createdAt" DESC, id DESC LIMIT @limit OFFSET @offset`, args)
	runs, err := collect(rows, err, "iac.Run.List", (*runRow).model)
	if err != nil {
		return nil, 0, err
	}
	total, err := count(ctx, reader, "iac.Run.List", `SELECT COUNT(*) FROM iac_runs WHERE `+filter, args)
	return runs, total, err
}

func (s runPG) FindLastApplied(ctx context.Context, ref StackRef) (*models.Run, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+runColumns+` FROM iac_runs
		WHERE "projectId" = @projectId AND "stackId"::text = @stackId AND status = @status
		ORDER BY "finishedAt" DESC NULLS FIRST LIMIT 1`,
		pgx.NamedArgs{"projectId": ref.ProjectID, "stackId": ref.StackID, "status": string(models.RunStatusApplied)})
	return first(rows, err, "iac.Run.FindLastApplied", (*runRow).model)
}

func (s runPG) ListLatestByProjectID(ctx context.Context, projectID string) ([]*models.Run, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT DISTINCT ON ("stackId") `+runColumns+` FROM iac_runs
		WHERE "projectId" = @projectId ORDER BY "stackId", "createdAt" DESC, id DESC`, pgx.NamedArgs{"projectId": projectID})
	return collect(rows, err, "iac.Run.ListLatestByProjectID", (*runRow).model)
}

// CountActive reads the primary: it guards the active-run limit under the stack lock.
func (s runPG) CountActive(ctx context.Context, stackID string, isPullRequest *bool) (int, error) {
	args := pgx.NamedArgs{"stackId": stackID, "active": activeRunStatuses, "pullRequest": string(models.RunTriggerPullRequest),
		"running": string(models.RunJobStatusRunning)}
	sql := `SELECT COUNT(*) FROM iac_runs WHERE "stackId"::text = @stackId AND status = ANY(@active::text[])`
	switch {
	case isPullRequest == nil:
	case *isPullRequest:
		sql += ` AND trigger = @pullRequest AND NOT EXISTS (SELECT 1 FROM iac_run_jobs
			WHERE iac_run_jobs."runId" = iac_runs.id AND iac_run_jobs.status = @running
			AND iac_run_jobs."cancelRequestedAt" IS NOT NULL)`
	default:
		sql += ` AND trigger <> @pullRequest`
	}
	return count(ctx, s.conn.Writer(), "iac.Run.CountActive", sql, args)
}

func (s runPG) ListActiveForPullRequest(ctx context.Context, stackID string, pullRequestNumber int) ([]*models.Run, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+runColumns+` FROM iac_runs WHERE "stackId"::text = @stackId
		AND trigger = @trigger AND "pullRequestNumber" = @number AND status = ANY(@active::text[])`,
		pgx.NamedArgs{"stackId": stackID, "trigger": string(models.RunTriggerPullRequest), "number": pullRequestNumber,
			"active": activeRunStatuses})
	return collect(rows, err, "iac.Run.ListActiveForPullRequest", (*runRow).model)
}

func (s runPG) FindActiveForCommit(ctx context.Context, stackID string, trigger models.RunTrigger, commitSha string) (*models.Run, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+runColumns+` FROM iac_runs WHERE "stackId"::text = @stackId
		AND trigger = @trigger AND "commitSha" = @commitSha AND status = ANY(@active::text[]) LIMIT 1`,
		pgx.NamedArgs{"stackId": stackID, "trigger": string(trigger), "commitSha": commitSha, "active": activeRunStatuses})
	return first(rows, err, "iac.Run.FindActiveForCommit", (*runRow).model)
}

func (s runPG) Insert(ctx context.Context, run *models.Run) error {
	return exec(ctx, s.conn, "iac.Run.Insert", `INSERT INTO iac_runs (id, "projectId", "stackId", status, kind, trigger,
		message, branch, "commitSha", repository, "vcsProvider", "pullRequestNumber", "createdByUserId",
		"confirmedByUserId", "autoApply", engine, "engineVersion", "customImage", "customCommand", "workingDirectory",
		"baseStateVersionId", "resourcesToAdd", "resourcesToChange", "resourcesToDestroy", "errorMessage", "startedAt",
		"finishedAt", "createdAt") VALUES (@id, @projectId, @stackId, @status, @kind, @trigger, @message, @branch,
		@commitSha, @repository, @vcsProvider, @pullRequestNumber, @createdByUserId, @confirmedByUserId, @autoApply,
		@engine, @engineVersion, @customImage, @customCommand, @workingDirectory, @baseStateVersionId, @resourcesToAdd,
		@resourcesToChange, @resourcesToDestroy, @errorMessage, @startedAt, @finishedAt, @createdAt)`, runArgs(run))
}

func (s runPG) Save(ctx context.Context, run *models.Run) error {
	return exec(ctx, s.conn, "iac.Run.Save", `UPDATE iac_runs SET status = @status, kind = @kind, trigger = @trigger,
		message = @message, branch = @branch, "commitSha" = @commitSha, repository = @repository,
		"vcsProvider" = @vcsProvider, "pullRequestNumber" = @pullRequestNumber, "createdByUserId" = @createdByUserId,
		"confirmedByUserId" = @confirmedByUserId, "autoApply" = @autoApply, engine = @engine,
		"engineVersion" = @engineVersion, "customImage" = @customImage, "customCommand" = @customCommand,
		"workingDirectory" = @workingDirectory, "baseStateVersionId" = @baseStateVersionId,
		"resourcesToAdd" = @resourcesToAdd, "resourcesToChange" = @resourcesToChange,
		"resourcesToDestroy" = @resourcesToDestroy, "errorMessage" = @errorMessage, "startedAt" = @startedAt,
		"finishedAt" = @finishedAt, "updatedAt" = NOW() WHERE id = @id`, runArgs(run))
}

func (s runPG) SavePlan(ctx context.Context, runID string, plan RunPlan) error {
	return exec(ctx, s.conn, "iac.Run.SavePlan", `UPDATE iac_runs SET "encryptedPlanFile" = @file,
		"encryptedPlanReview" = @review, "updatedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": runID, "file": plan.EncryptedPlanFile, "review": plan.EncryptedPlanReview})
}

func (s runPG) FindPlan(ctx context.Context, runID string) (*RunPlan, error) {
	var plan RunPlan
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "encryptedPlanFile", "encryptedPlanReview" FROM iac_runs
		WHERE id::text = @id`, pgx.NamedArgs{"id": runID}).Scan(&plan.EncryptedPlanFile, &plan.EncryptedPlanReview)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // see Store
	}
	if err != nil {
		return nil, dbErr("iac.Run.FindPlan", err)
	}
	if plan.EncryptedPlanFile == nil || plan.EncryptedPlanReview == nil {
		return nil, nil //nolint:nilnil // a run without a plan
	}
	return &plan, nil
}

func (s runPG) FindPlanReview(ctx context.Context, runID string) ([]byte, error) {
	var review []byte
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "encryptedPlanReview" FROM iac_runs WHERE id::text = @id`,
		pgx.NamedArgs{"id": runID}).Scan(&review)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("iac.Run.FindPlanReview", err)
	}
	return review, nil
}

// HasPlan reads the primary: it decides a transition in the same transaction that wrote the plan.
func (s runPG) HasPlan(ctx context.Context, runID string) (bool, error) {
	n, err := count(ctx, s.conn.Writer(), "iac.Run.HasPlan",
		`SELECT COUNT(*) FROM iac_runs WHERE id::text = @id AND "encryptedPlanFile" IS NOT NULL`, pgx.NamedArgs{"id": runID})
	return n > 0, err
}

type runJobPG struct{ conn pgtx.Conn }

type runJobRow struct {
	ID                string     `db:"id"`
	RunID             string     `db:"runId"`
	ProjectID         string     `db:"projectId"`
	StackID           string     `db:"stackId"`
	Type              string     `db:"type"`
	Status            string     `db:"status"`
	IsSpeculative     bool       `db:"isSpeculative"`
	GatewayID         *string    `db:"gatewayId"`
	TokenHash         *string    `db:"tokenHash"`
	ClaimedAt         *time.Time `db:"claimedAt"`
	LeaseExpiresAt    *time.Time `db:"leaseExpiresAt"`
	CancelRequestedAt *time.Time `db:"cancelRequestedAt"`
	FinishedAt        *time.Time `db:"finishedAt"`
	ExitCode          *int       `db:"exitCode"`
	ErrorMessage      *string    `db:"errorMessage"`
	CreatedAt         time.Time  `db:"createdAt"`
}

func runJobColumns(table string) string {
	return table + `.id::text AS id, ` + table + `."runId"::text AS "runId", ` + table + `."projectId", ` + table +
		`."stackId"::text AS "stackId", ` + table + `.type, ` + table + `.status, ` + table + `."isSpeculative", ` + table +
		`."gatewayId"::text AS "gatewayId", ` + table + `."tokenHash", ` + table + `."claimedAt", ` + table +
		`."leaseExpiresAt", ` + table + `."cancelRequestedAt", ` + table + `."finishedAt", ` + table + `."exitCode", ` +
		table + `."errorMessage", ` + table + `."createdAt"`
}

var jobColumns = runJobColumns("iac_run_jobs")

func (r *runJobRow) model() *models.RunJob {
	return models.RestoreRunJob(models.RunJobRecord{
		ID: r.ID, RunID: r.RunID, ProjectID: r.ProjectID, StackID: r.StackID, Type: models.RunJobType(r.Type),
		Status: models.RunJobStatus(r.Status), IsSpeculative: r.IsSpeculative, GatewayID: r.GatewayID,
		TokenHash: r.TokenHash, ClaimedAt: r.ClaimedAt, LeaseExpiresAt: r.LeaseExpiresAt,
		CancelRequestedAt: r.CancelRequestedAt, FinishedAt: r.FinishedAt, ExitCode: r.ExitCode,
		ErrorMessage: r.ErrorMessage, CreatedAt: r.CreatedAt,
	})
}

func runJobArgs(job *models.RunJob) pgx.NamedArgs {
	rec := job.Record()
	return pgx.NamedArgs{
		"id": rec.ID, "runId": rec.RunID, "projectId": rec.ProjectID, "stackId": rec.StackID, "type": string(rec.Type),
		"status": string(rec.Status), "isSpeculative": rec.IsSpeculative, "gatewayId": rec.GatewayID,
		"tokenHash": rec.TokenHash, "claimedAt": rec.ClaimedAt, "leaseExpiresAt": rec.LeaseExpiresAt,
		"cancelRequestedAt": rec.CancelRequestedAt, "finishedAt": rec.FinishedAt, "exitCode": rec.ExitCode,
		"errorMessage": rec.ErrorMessage, "createdAt": rec.CreatedAt,
	}
}

func (s runJobPG) FindByIDForUpdate(ctx context.Context, id string) (*models.RunJob, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+jobColumns+` FROM iac_run_jobs WHERE id::text = @id FOR UPDATE`,
		pgx.NamedArgs{"id": id})
	return first(rows, err, "iac.RunJob.FindByIDForUpdate", (*runJobRow).model)
}

func (s runJobPG) FindByID(ctx context.Context, id string) (*models.RunJob, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+jobColumns+` FROM iac_run_jobs WHERE id::text = @id`,
		pgx.NamedArgs{"id": id})
	return first(rows, err, "iac.RunJob.FindByID", (*runJobRow).model)
}

func (s runJobPG) ListByRunID(ctx context.Context, runID string) ([]*models.RunJob, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+jobColumns+` FROM iac_run_jobs
		WHERE "runId"::text = @runId ORDER BY "createdAt"`, pgx.NamedArgs{"runId": runID})
	return collect(rows, err, "iac.RunJob.ListByRunID", (*runJobRow).model)
}

func (s runJobPG) FindClaimable(ctx context.Context, scope ExecutorScope, limit int) ([]*models.RunJob, error) {
	pools := scope.GatewayPoolIDs
	if pools == nil {
		pools = []string{}
	}
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+jobColumns+` FROM iac_run_jobs
		JOIN iac_project_settings ON iac_project_settings."projectId" = iac_run_jobs."projectId"
		JOIN iac_stacks ON iac_stacks.id = iac_run_jobs."stackId"
		JOIN projects ON projects.id = iac_run_jobs."projectId"
		WHERE iac_run_jobs.status = @queued AND projects."deleteAfter" IS NULL
		AND (iac_project_settings."gatewayId"::text = @gatewayId OR iac_project_settings."gatewayPoolId"::text = ANY(@pools::text[]))
		AND (iac_run_jobs."isSpeculative" OR iac_stacks."lockId" IS NULL OR iac_stacks."lockedByRunId" = iac_run_jobs."runId")
		ORDER BY iac_run_jobs."isSpeculative" ASC, iac_run_jobs."createdAt" ASC, iac_run_jobs.id ASC LIMIT @limit`,
		pgx.NamedArgs{"queued": string(models.RunJobStatusQueued), "gatewayId": scope.GatewayID, "pools": pools, "limit": limit})
	return collect(rows, err, "iac.RunJob.FindClaimable", (*runJobRow).model)
}

func (s runJobPG) FindWithExpiredLease(ctx context.Context, now time.Time, limit int) ([]*models.RunJob, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+jobColumns+` FROM iac_run_jobs WHERE status = @running
		AND "leaseExpiresAt" <= @now ORDER BY "leaseExpiresAt" LIMIT @limit`,
		pgx.NamedArgs{"running": string(models.RunJobStatusRunning), "now": now, "limit": limit})
	return collect(rows, err, "iac.RunJob.FindWithExpiredLease", (*runJobRow).model)
}

func (s runJobPG) Insert(ctx context.Context, job *models.RunJob) error {
	return exec(ctx, s.conn, "iac.RunJob.Insert", `INSERT INTO iac_run_jobs (id, "runId", "projectId", "stackId", type,
		status, "isSpeculative", "gatewayId", "tokenHash", "claimedAt", "leaseExpiresAt", "cancelRequestedAt",
		"finishedAt", "exitCode", "errorMessage", "createdAt") VALUES (@id, @runId, @projectId, @stackId, @type, @status,
		@isSpeculative, @gatewayId, @tokenHash, @claimedAt, @leaseExpiresAt, @cancelRequestedAt, @finishedAt, @exitCode,
		@errorMessage, @createdAt)`, runJobArgs(job))
}

func (s runJobPG) Save(ctx context.Context, job *models.RunJob) error {
	return exec(ctx, s.conn, "iac.RunJob.Save", `UPDATE iac_run_jobs SET type = @type, status = @status,
		"isSpeculative" = @isSpeculative, "gatewayId" = @gatewayId, "tokenHash" = @tokenHash, "claimedAt" = @claimedAt,
		"leaseExpiresAt" = @leaseExpiresAt, "cancelRequestedAt" = @cancelRequestedAt, "finishedAt" = @finishedAt,
		"exitCode" = @exitCode, "errorMessage" = @errorMessage, "updatedAt" = NOW() WHERE id = @id`, runJobArgs(job))
}

func (s runJobPG) RenewLease(ctx context.Context, job *models.RunJob, now time.Time) (*models.RunJob, error) {
	rec := job.Record()
	args := pgx.NamedArgs{"id": rec.ID, "tokenHash": rec.TokenHash, "running": string(models.RunJobStatusRunning),
		"now": now, "lease": rec.LeaseExpiresAt, "cancel": rec.CancelRequestedAt}
	const held = `id = @id AND "tokenHash" = @tokenHash AND status = @running AND "leaseExpiresAt" > @now`
	if rec.CancelRequestedAt != nil {
		if err := exec(ctx, s.conn, "iac.RunJob.RenewLease", `UPDATE iac_run_jobs SET "cancelRequestedAt" = @cancel,
			"updatedAt" = NOW() WHERE `+held+` AND "cancelRequestedAt" IS NULL`, args); err != nil {
			return nil, err
		}
	}
	rows, err := s.conn.Writer().Query(ctx, `UPDATE iac_run_jobs SET "leaseExpiresAt" = @lease, "updatedAt" = NOW()
		WHERE `+held+` RETURNING `+jobColumns, args)
	return first(rows, err, "iac.RunJob.RenewLease", (*runJobRow).model)
}

type runLogPG struct{ conn pgtx.Conn }

func (s runLogPG) Append(ctx context.Context, jobID string, chunk []byte) error {
	return exec(ctx, s.conn, "iac.RunLog.Append", `INSERT INTO iac_run_logs ("jobId", "encryptedChunk")
		VALUES (@jobId, @chunk)`, pgx.NamedArgs{"jobId": jobID, "chunk": chunk})
}

// SizeByJobID reads the primary: it guards the log size limit.
func (s runLogPG) SizeByJobID(ctx context.Context, jobID string) (int, error) {
	return count(ctx, s.conn.Writer(), "iac.RunLog.SizeByJobID",
		`SELECT COALESCE(SUM(octet_length("encryptedChunk")), 0) FROM iac_run_logs WHERE "jobId"::text = @jobId`,
		pgx.NamedArgs{"jobId": jobID})
}

func (s runLogPG) ListByRunID(ctx context.Context, runID string, afterID *string, limit int) ([]RunLogChunk, error) {
	var after *int64
	if afterID != nil {
		n, err := strconv.ParseInt(*afterID, 10, 64)
		if err != nil {
			return nil, dbErr("iac.RunLog.ListByRunID", err)
		}
		after = &n
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT iac_run_logs.id, iac_run_logs."jobId"::text AS "jobId",
		iac_run_logs."encryptedChunk" FROM iac_run_logs JOIN iac_run_jobs ON iac_run_jobs.id = iac_run_logs."jobId"
		WHERE iac_run_jobs."runId"::text = @runId AND (@after::bigint IS NULL OR iac_run_logs.id > @after::bigint)
		ORDER BY iac_run_logs.id LIMIT @limit`, pgx.NamedArgs{"runId": runID, "after": after, "limit": limit})
	type row struct {
		ID             int64  `db:"id"`
		JobID          string `db:"jobId"`
		EncryptedChunk []byte `db:"encryptedChunk"`
	}
	return collect(rows, err, "iac.RunLog.ListByRunID", func(r *row) RunLogChunk {
		return RunLogChunk{ID: strconv.FormatInt(r.ID, 10), JobID: r.JobID, EncryptedChunk: r.EncryptedChunk}
	})
}

type stateVersionPG struct{ conn pgtx.Conn }

type stateVersionRow struct {
	ID              string    `db:"id"`
	ProjectID       string    `db:"projectId"`
	StackID         string    `db:"stackId"`
	Version         int       `db:"version"`
	RunID           *string   `db:"runId"`
	CreatedByUserID *string   `db:"createdByUserId"`
	Checksum        string    `db:"checksum"`
	Lineage         string    `db:"lineage"`
	ResourceCount   int       `db:"resourceCount"`
	SizeBytes       int       `db:"sizeBytes"`
	CreatedAt       time.Time `db:"createdAt"`
}

const stateVersionColumns = `id::text AS id, "projectId", "stackId"::text AS "stackId", version, "runId"::text AS "runId",
	"createdByUserId"::text AS "createdByUserId", checksum, lineage, "resourceCount", "sizeBytes", "createdAt"`

func (r *stateVersionRow) record() models.StateVersionRecord {
	return models.StateVersionRecord{
		ID: r.ID, ProjectID: r.ProjectID, StackID: r.StackID, Version: r.Version, RunID: r.RunID,
		CreatedByUserID: r.CreatedByUserID, Checksum: r.Checksum, Lineage: r.Lineage, ResourceCount: r.ResourceCount,
		SizeBytes: r.SizeBytes, CreatedAt: r.CreatedAt,
	}
}

func (s stateVersionPG) FindByID(ctx context.Context, ref StackRef, id string) (*models.StateVersionRecord, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+stateVersionColumns+` FROM iac_state_versions
		WHERE "projectId" = @projectId AND "stackId"::text = @stackId AND id::text = @id`,
		pgx.NamedArgs{"projectId": ref.ProjectID, "stackId": ref.StackID, "id": id})
	return first(rows, err, "iac.StateVersion.FindByID", func(r *stateVersionRow) *models.StateVersionRecord {
		rec := r.record()
		return &rec
	})
}

// FindLatestVersionNumber reads the primary: it numbers the next version under the stack lock.
func (s stateVersionPG) FindLatestVersionNumber(ctx context.Context, stackID string) (int, error) {
	return count(ctx, s.conn.Writer(), "iac.StateVersion.FindLatestVersionNumber",
		`SELECT COALESCE(MAX(version), 0) FROM iac_state_versions WHERE "stackId"::text = @stackId`,
		pgx.NamedArgs{"stackId": stackID})
}

func (s stateVersionPG) List(ctx context.Context, ref StackRef, limit, offset int) ([]models.StateVersionRecord, int, error) {
	args := pgx.NamedArgs{"projectId": ref.ProjectID, "stackId": ref.StackID, "limit": limit, "offset": offset}
	const filter = `"projectId" = @projectId AND "stackId"::text = @stackId`
	reader := s.conn.Reader(pgtx.Replica)
	rows, err := reader.Query(ctx, `SELECT `+stateVersionColumns+` FROM iac_state_versions WHERE `+filter+`
		ORDER BY version DESC LIMIT @limit OFFSET @offset`, args)
	versions, err := collect(rows, err, "iac.StateVersion.List", (*stateVersionRow).record)
	if err != nil {
		return nil, 0, err
	}
	total, err := count(ctx, reader, "iac.StateVersion.List", `SELECT COUNT(*) FROM iac_state_versions WHERE `+filter, args)
	return versions, total, err
}

func (s stateVersionPG) findBlob(ctx context.Context, column, id, op string) ([]byte, error) {
	var blob []byte
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "`+column+`" FROM iac_state_versions WHERE id::text = @id`,
		pgx.NamedArgs{"id": id}).Scan(&blob)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return blob, nil
}

func (s stateVersionPG) FindEncryptedState(ctx context.Context, id string) ([]byte, error) {
	return s.findBlob(ctx, "encryptedState", id, "iac.StateVersion.FindEncryptedState")
}

func (s stateVersionPG) FindEncryptedSummary(ctx context.Context, id string) ([]byte, error) {
	return s.findBlob(ctx, "encryptedSummary", id, "iac.StateVersion.FindEncryptedSummary")
}

func (s stateVersionPG) Insert(ctx context.Context, v *models.StateVersionRecord, encryptedState, encryptedSummary []byte) error {
	return exec(ctx, s.conn, "iac.StateVersion.Insert", `INSERT INTO iac_state_versions (id, "projectId", "stackId",
		version, "runId", "createdByUserId", "encryptedState", "encryptedSummary", checksum, lineage, "resourceCount",
		"sizeBytes", "createdAt") VALUES (@id, @projectId, @stackId, @version, @runId, @createdByUserId, @state, @summary,
		@checksum, @lineage, @resourceCount, @sizeBytes, @createdAt)`, pgx.NamedArgs{
		"id": v.ID, "projectId": v.ProjectID, "stackId": v.StackID, "version": v.Version, "runId": v.RunID,
		"createdByUserId": v.CreatedByUserID, "state": encryptedState, "summary": encryptedSummary,
		"checksum": v.Checksum, "lineage": v.Lineage, "resourceCount": v.ResourceCount, "sizeBytes": v.SizeBytes,
		"createdAt": v.CreatedAt,
	})
}
