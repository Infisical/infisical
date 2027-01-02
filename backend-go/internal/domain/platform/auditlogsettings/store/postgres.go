package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store {
	return &postgres{conn: conn}
}

func projectIDArg(scope models.Scope) *string {
	if scope.ProjectID == "" {
		return nil
	}
	return &scope.ProjectID
}

func (s *postgres) FindOverrides(ctx context.Context, scope models.Scope) (models.Overrides, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT "eventClass", "isEnabled" FROM audit_log_settings
		WHERE "orgId" = @orgId AND "projectId" IS NOT DISTINCT FROM @projectId`,
		pgx.NamedArgs{"orgId": scope.OrgID, "projectId": projectIDArg(scope)})
	if err != nil {
		return models.Overrides{}, errutil.DatabaseErr("Failed to load audit log settings").WithErrf("FindOverrides(orgId=%s): %w", scope.OrgID, err)
	}
	defer rows.Close()
	saved := map[auditlog.EventClass]bool{}
	for rows.Next() {
		var class string
		var isEnabled bool
		if err := rows.Scan(&class, &isEnabled); err != nil {
			return models.Overrides{}, errutil.DatabaseErr("Failed to load audit log settings").WithErrf("FindOverrides scan: %w", err)
		}
		saved[auditlog.EventClass(class)] = isEnabled
	}
	if err := rows.Err(); err != nil {
		return models.Overrides{}, errutil.DatabaseErr("Failed to load audit log settings").WithErrf("FindOverrides rows: %w", err)
	}
	return models.RestoreOverrides(saved), nil
}

func (s *postgres) ReplaceOverrides(ctx context.Context, scope models.Scope, overrides models.Overrides) error {
	args := pgx.NamedArgs{"orgId": scope.OrgID, "projectId": projectIDArg(scope)}
	if _, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM audit_log_settings WHERE "orgId" = @orgId AND "projectId" IS NOT DISTINCT FROM @projectId`, args); err != nil {
		return errutil.DatabaseErr("Failed to save audit log settings").WithErrf("ReplaceOverrides delete(orgId=%s): %w", scope.OrgID, err)
	}
	for _, setting := range overrides.Configurable() {
		if _, err := s.conn.Writer().Exec(ctx, `
			INSERT INTO audit_log_settings ("orgId", "projectId", "eventClass", "isEnabled")
			VALUES (@orgId, @projectId, @eventClass, @isEnabled)`,
			pgx.NamedArgs{
				"orgId": scope.OrgID, "projectId": projectIDArg(scope),
				"eventClass": string(setting.EventClass), "isEnabled": setting.IsEnabled,
			}); err != nil {
			return errutil.DatabaseErr("Failed to save audit log settings").WithErrf("ReplaceOverrides insert(orgId=%s): %w", scope.OrgID, err)
		}
	}
	return nil
}

// The TypeScript backend takes the same lock (pgAdvisoryLockHashText: |hashtext(key)| mod 2^31), so
// updates from both backends serialize during a rolling deploy.
func (s *postgres) LockScope(ctx context.Context, scope models.Scope) error {
	scopeID := scope.OrgID
	if scope.ProjectID != "" {
		scopeID = scope.ProjectID
	}
	if _, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock(abs(hashtext(@key)::bigint) % 2147483648)`,
		pgx.NamedArgs{"key": "audit-log-settings-update:" + scopeID}); err != nil {
		return errutil.DatabaseErr("Failed to lock audit log settings").WithErrf("LockScope(scope=%s): %w", scopeID, err)
	}
	return nil
}

// TODO(port): organizations - read through the organizations domain once it is ported.
func (s *postgres) FindOrganization(ctx context.Context, orgID string) (*Organization, error) {
	var org Organization
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT "shouldUseNewPrivilegeSystem" FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&org.UsesNewPrivilegeSystem)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErrf("FindOrganization(id=%s): %w", orgID, err)
	}
	return &org, nil
}

// TODO(port): projects - read through the projects domain once it is ported.
func (s *postgres) FindProject(ctx context.Context, projectID string) (*Project, error) {
	var project Project
	var days *int32
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT "orgId"::text, name, "auditLogsRetentionDays" FROM projects WHERE id = @id`,
		pgx.NamedArgs{"id": projectID}).Scan(&project.OrgID, &project.Name, &days)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project").WithErrf("FindProject(id=%s): %w", projectID, err)
	}
	if days != nil {
		d := int(*days)
		project.AuditLogsRetentionDays = &d
	}
	return &project, nil
}

func (s *postgres) SetProjectRetention(ctx context.Context, projectID string, days *int) error {
	if _, err := s.conn.Writer().Exec(ctx,
		`UPDATE projects SET "auditLogsRetentionDays" = @days, "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": projectID, "days": days}); err != nil {
		return errutil.DatabaseErr("Failed to update project").WithErrf("SetProjectRetention(id=%s): %w", projectID, err)
	}
	return nil
}
