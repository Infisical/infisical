package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type stackPG struct{ conn pgtx.Conn }

type engineLockJSON struct {
	ID    string         `json:"id"`
	RunID string         `json:"runId"`
	Info  map[string]any `json:"info"`
}

type stackRow struct {
	ID                    string     `db:"id"`
	ProjectID             string     `db:"projectId"`
	Name                  string     `db:"name"`
	Description           string     `db:"description"`
	Engine                string     `db:"engine"`
	EngineVersion         string     `db:"engineVersion"`
	CustomImage           *string    `db:"customImage"`
	CustomCommand         *string    `db:"customCommand"`
	WorkingDirectory      string     `db:"workingDirectory"`
	AutoApply             bool       `db:"autoApply"`
	Branch                *string    `db:"branch"`
	TriggerPaths          []string   `db:"triggerPaths"`
	CurrentStateVersionID *string    `db:"currentStateVersionId"`
	LockID                *string    `db:"lockId"`
	LockedByRunID         *string    `db:"lockedByRunId"`
	LockedByUserID        *string    `db:"lockedByUserId"`
	LockReason            *string    `db:"lockReason"`
	LockedAt              *time.Time `db:"lockedAt"`
	EngineLock            []byte     `db:"engineLock"`
	CreatedAt             time.Time  `db:"createdAt"`
}

const stackColumns = `id::text AS id, "projectId", name, description, engine, "engineVersion", "customImage",
	"customCommand", "workingDirectory", "autoApply", branch, "triggerPaths",
	"currentStateVersionId"::text AS "currentStateVersionId", "lockId"::text AS "lockId",
	"lockedByRunId"::text AS "lockedByRunId", "lockedByUserId"::text AS "lockedByUserId", "lockReason", "lockedAt",
	"engineLock", "createdAt"`

func (r *stackRow) model() *models.Stack {
	var engineLock *models.EngineLock
	if len(r.EngineLock) > 0 {
		var l engineLockJSON
		if json.Unmarshal(r.EngineLock, &l) == nil {
			engineLock = &models.EngineLock{ID: l.ID, RunID: l.RunID, Info: l.Info}
		}
	}
	triggerPaths := r.TriggerPaths
	if triggerPaths == nil {
		triggerPaths = []string{}
	}
	return models.RestoreStack(models.StackRecord{
		ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Description: r.Description, Engine: models.Engine(r.Engine),
		EngineVersion: r.EngineVersion, CustomImage: r.CustomImage, CustomCommand: r.CustomCommand,
		WorkingDir: r.WorkingDirectory, AutoApply: r.AutoApply, Branch: r.Branch, TriggerPaths: triggerPaths,
		CurrentStateVersionID: r.CurrentStateVersionID, LockID: r.LockID, LockedByRunID: r.LockedByRunID,
		LockedByUserID: r.LockedByUserID, LockReason: r.LockReason, LockedAt: r.LockedAt, EngineLock: engineLock,
		CreatedAt: r.CreatedAt,
	})
}

func stackArgs(s *models.Stack) pgx.NamedArgs {
	rec := s.Record()
	var engineLock *string
	if rec.EngineLock != nil {
		info := rec.EngineLock.Info
		if info == nil {
			info = map[string]any{}
		}
		raw, _ := json.Marshal( //nolint:errcheck,errchkjson // the lock info was decoded from JSON, so it always re-encodes
			engineLockJSON{ID: rec.EngineLock.ID, RunID: rec.EngineLock.RunID, Info: info})
		text := string(raw)
		engineLock = &text
	}
	triggerPaths := rec.TriggerPaths
	if triggerPaths == nil {
		triggerPaths = []string{}
	}
	return pgx.NamedArgs{
		"id": rec.ID, "projectId": rec.ProjectID, "name": rec.Name, "description": rec.Description,
		"engine": string(rec.Engine), "engineVersion": rec.EngineVersion, "customImage": rec.CustomImage,
		"customCommand": rec.CustomCommand, "workingDirectory": rec.WorkingDir, "autoApply": rec.AutoApply,
		"branch": rec.Branch, "triggerPaths": triggerPaths, "currentStateVersionId": rec.CurrentStateVersionID,
		"lockId": rec.LockID, "lockedByRunId": rec.LockedByRunID, "lockedByUserId": rec.LockedByUserID,
		"lockReason": rec.LockReason, "lockedAt": rec.LockedAt, "engineLock": engineLock, "createdAt": rec.CreatedAt,
	}
}

func duplicateStackName(s *models.Stack) error {
	return errutil.Conflict("This project already has a stack named '%s'", s.Name())
}

func (s stackPG) FindByID(ctx context.Context, ref StackRef) (*models.Stack, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+stackColumns+` FROM iac_stacks
		WHERE "projectId" = @projectId AND id::text = @id`, pgx.NamedArgs{"projectId": ref.ProjectID, "id": ref.StackID})
	return first(rows, err, "iac.Stack.FindByID", (*stackRow).model)
}

func (s stackPG) ListByProjectID(ctx context.Context, projectID string) ([]*models.Stack, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+stackColumns+` FROM iac_stacks
		WHERE "projectId" = @projectId ORDER BY name, id`, pgx.NamedArgs{"projectId": projectID})
	return collect(rows, err, "iac.Stack.ListByProjectID", (*stackRow).model)
}

// CountByProjectID reads the primary: it guards the stack limit under the project lock.
func (s stackPG) CountByProjectID(ctx context.Context, projectID string) (int, error) {
	return count(ctx, s.conn.Writer(), "iac.Stack.CountByProjectID",
		`SELECT COUNT(*) FROM iac_stacks WHERE "projectId" = @projectId`, pgx.NamedArgs{"projectId": projectID})
}

func (s stackPG) Insert(ctx context.Context, stack *models.Stack) error {
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO iac_stacks (id, "projectId", name, description, engine,
		"engineVersion", "customImage", "customCommand", "workingDirectory", "autoApply", branch, "triggerPaths",
		"currentStateVersionId", "lockId", "lockedByRunId", "lockedByUserId", "lockReason", "lockedAt", "engineLock", "createdAt")
		VALUES (@id, @projectId, @name, @description, @engine, @engineVersion, @customImage, @customCommand,
		@workingDirectory, @autoApply, @branch, @triggerPaths, @currentStateVersionId, @lockId, @lockedByRunId,
		@lockedByUserId, @lockReason, @lockedAt, @engineLock::jsonb, @createdAt)`, stackArgs(stack))
	if isUniqueViolation(err) {
		return duplicateStackName(stack)
	}
	if err != nil {
		return dbErr("iac.Stack.Insert", err)
	}
	return nil
}

func (s stackPG) Save(ctx context.Context, stack *models.Stack) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE iac_stacks SET name = @name, description = @description,
		engine = @engine, "engineVersion" = @engineVersion, "customImage" = @customImage, "customCommand" = @customCommand,
		"workingDirectory" = @workingDirectory, "autoApply" = @autoApply, branch = @branch, "triggerPaths" = @triggerPaths,
		"currentStateVersionId" = @currentStateVersionId, "lockId" = @lockId, "lockedByRunId" = @lockedByRunId,
		"lockedByUserId" = @lockedByUserId, "lockReason" = @lockReason, "lockedAt" = @lockedAt,
		"engineLock" = @engineLock::jsonb, "updatedAt" = NOW() WHERE id = @id`, stackArgs(stack))
	if isUniqueViolation(err) {
		return duplicateStackName(stack)
	}
	if err != nil {
		return dbErr("iac.Stack.Save", err)
	}
	return nil
}

func (s stackPG) Delete(ctx context.Context, stack *models.Stack) error {
	return exec(ctx, s.conn, "iac.Stack.Delete", `DELETE FROM iac_stacks WHERE id = @id`, pgx.NamedArgs{"id": stack.ID()})
}

type variablePG struct{ conn pgtx.Conn }

type variableRow struct {
	ID             string    `db:"id"`
	ProjectID      string    `db:"projectId"`
	StackID        *string   `db:"stackId"`
	Key            string    `db:"key"`
	Category       string    `db:"category"`
	EncryptedValue []byte    `db:"encryptedValue"`
	IsSensitive    bool      `db:"isSensitive"`
	IsHcl          bool      `db:"isHcl"`
	Description    string    `db:"description"`
	UpdatedAt      time.Time `db:"updatedAt"`
}

const variableColumns = `id::text AS id, "projectId", "stackId"::text AS "stackId", key, category, "encryptedValue",
	"isSensitive", "isHcl", description, "updatedAt"`

func (r *variableRow) model() *models.Variable {
	return models.RestoreVariable(models.VariableRecord{
		ID: r.ID, ProjectID: r.ProjectID, StackID: r.StackID, EncryptedValue: r.EncryptedValue, UpdatedAt: r.UpdatedAt,
		VariableAttributes: models.VariableAttributes{
			Key: r.Key, Category: models.VariableCategory(r.Category), IsSensitive: r.IsSensitive, IsHcl: r.IsHcl,
			Description: r.Description,
		},
	})
}

const scopeFilter = `"projectId" = @projectId AND "stackId" IS NOT DISTINCT FROM @stackId::uuid`

func scopeArgs(scope VariableScope) pgx.NamedArgs {
	return pgx.NamedArgs{"projectId": scope.ProjectID, "stackId": scope.StackID}
}

func duplicateVariableKey(v *models.Variable) error {
	owner, kind := "project", "an environment"
	if v.StackID() != nil {
		owner = "stack"
	}
	if v.Category() == models.VariableCategoryTerraform {
		kind = "a Terraform"
	}
	return errutil.Conflict("This %s already has %s variable named '%s'", owner, kind, v.Key())
}

func (s variablePG) ListByScope(ctx context.Context, scope VariableScope) ([]*models.Variable, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+variableColumns+` FROM iac_variables
		WHERE `+scopeFilter+` ORDER BY category, key`, scopeArgs(scope))
	return collect(rows, err, "iac.Variable.ListByScope", (*variableRow).model)
}

func (s variablePG) ListForStack(ctx context.Context, ref StackRef) ([]*models.Variable, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+variableColumns+` FROM iac_variables
		WHERE "projectId" = @projectId AND ("stackId" IS NULL OR "stackId"::text = @stackId) ORDER BY category, key`,
		pgx.NamedArgs{"projectId": ref.ProjectID, "stackId": ref.StackID})
	return collect(rows, err, "iac.Variable.ListForStack", (*variableRow).model)
}

func (s variablePG) FindByID(ctx context.Context, scope VariableScope, id string) (*models.Variable, error) {
	args := scopeArgs(scope)
	args["id"] = id
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+variableColumns+` FROM iac_variables
		WHERE `+scopeFilter+` AND id::text = @id`, args)
	return first(rows, err, "iac.Variable.FindByID", (*variableRow).model)
}

// CountByScope reads the primary: it guards the variable limit under the variables lock.
func (s variablePG) CountByScope(ctx context.Context, scope VariableScope) (int, error) {
	return count(ctx, s.conn.Writer(), "iac.Variable.CountByScope",
		`SELECT COUNT(*) FROM iac_variables WHERE `+scopeFilter, scopeArgs(scope))
}

// TotalValueBytesByScope reads the primary for the same reason as CountByScope.
func (s variablePG) TotalValueBytesByScope(ctx context.Context, scope VariableScope, exceptID string) (int, error) {
	args := scopeArgs(scope)
	args["exceptId"] = exceptID
	return count(ctx, s.conn.Writer(), "iac.Variable.TotalValueBytesByScope",
		`SELECT COALESCE(SUM(octet_length("encryptedValue")), 0) FROM iac_variables
		WHERE `+scopeFilter+` AND (@exceptId = '' OR id::text <> @exceptId)`, args)
}

func variableArgs(v *models.Variable) pgx.NamedArgs {
	rec := v.Record()
	return pgx.NamedArgs{
		"id": rec.ID, "projectId": rec.ProjectID, "stackId": rec.StackID, "key": rec.Key, "category": string(rec.Category),
		"encryptedValue": rec.EncryptedValue, "isSensitive": rec.IsSensitive, "isHcl": rec.IsHcl,
		"description": rec.Description, "updatedAt": rec.UpdatedAt,
	}
}

func (s variablePG) Insert(ctx context.Context, v *models.Variable) error {
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO iac_variables (id, "projectId", "stackId", key, category,
		"encryptedValue", "isSensitive", "isHcl", description, "updatedAt")
		VALUES (@id, @projectId, @stackId, @key, @category, @encryptedValue, @isSensitive, @isHcl, @description, @updatedAt)`,
		variableArgs(v))
	if isUniqueViolation(err) {
		return duplicateVariableKey(v)
	}
	if err != nil {
		return dbErr("iac.Variable.Insert", err)
	}
	return nil
}

func (s variablePG) Save(ctx context.Context, v *models.Variable) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE iac_variables SET key = @key, category = @category,
		"encryptedValue" = @encryptedValue, "isSensitive" = @isSensitive, "isHcl" = @isHcl, description = @description,
		"updatedAt" = NOW() WHERE id = @id`, variableArgs(v))
	if isUniqueViolation(err) {
		return duplicateVariableKey(v)
	}
	if err != nil {
		return dbErr("iac.Variable.Save", err)
	}
	return nil
}

func (s variablePG) Delete(ctx context.Context, v *models.Variable) error {
	return exec(ctx, s.conn, "iac.Variable.Delete", `DELETE FROM iac_variables WHERE id = @id`, pgx.NamedArgs{"id": v.ID()})
}
