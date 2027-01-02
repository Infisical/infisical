package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by app_connections and github_app_connections.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const (
	uniqueViolation     = "23505"
	foreignKeyViolation = "23503"

	autoApprovalBlocker = "Cannot delete this App Connection because one or more approval policies use it in their auto-approval rules. Remove it from those rules first."
	inUseMessage        = "Cannot delete App Connection with existing connections. Remove all existing connections and try again."
)

// deleteBlockers maps a foreign key that blocks a delete to what the admin has to change to unblock it.
var deleteBlockers = map[string]string{
	"approval_policy_auto_approval_inputs_connectionid_foreign":     autoApprovalBlocker,
	"approval_policy_auto_approval_conditions_connectionid_foreign": autoApprovalBlocker,
	"auto_approval_condition_contexts_connectionid_foreign":         autoApprovalBlocker,
	"organizations_aiconnectionid_foreign":                          "Cannot delete this App Connection because the organization's AI features use it. Change the connection under Organization Settings > General > Model Selection first.",
	"certificate_authority_secret_appconnectionid_foreign":          "Cannot delete this App Connection because a certificate authority signs with an AWS KMS key reached through it. Delete that certificate authority first.",
	"pki_microsoft_autoenrollment_configs_appconnectionid_foreign":  "Cannot delete this App Connection because Microsoft Autoenrollment on an application's certificate profile looks up computers through it. Turn off Microsoft Autoenrollment there, or pick another LDAP connection, first.",
}

const columns = `c.id, c.name, c.description, c.app, c.method, c."encryptedCredentials", c."encryptedConfiguration", c.version,
	c."orgId", c."projectId", c."gatewayId", c."gatewayPoolId", c."isPlatformManagedCredentials", c."isAutoRotationEnabled",
	c."createdAt", c."updatedAt"`

type row struct {
	ID                           uuid.UUID  `db:"id"`
	Name                         string     `db:"name"`
	Description                  *string    `db:"description"`
	App                          string     `db:"app"`
	Method                       string     `db:"method"`
	EncryptedCredentials         []byte     `db:"encryptedCredentials"`
	EncryptedConfiguration       []byte     `db:"encryptedConfiguration"`
	Version                      int        `db:"version"`
	OrgID                        uuid.UUID  `db:"orgId"`
	ProjectID                    *string    `db:"projectId"`
	GatewayID                    *uuid.UUID `db:"gatewayId"`
	GatewayPoolID                *uuid.UUID `db:"gatewayPoolId"`
	IsPlatformManagedCredentials *bool      `db:"isPlatformManagedCredentials"`
	IsAutoRotationEnabled        bool       `db:"isAutoRotationEnabled"`
	CreatedAt                    time.Time  `db:"createdAt"`
	UpdatedAt                    time.Time  `db:"updatedAt"`
}

func (r *row) model() *models.AppConnection {
	projectID := ""
	if r.ProjectID != nil {
		projectID = *r.ProjectID
	}
	return models.Restore(models.Record{
		ID: r.ID, Name: r.Name, Description: r.Description, App: models.Provider(r.App), Method: r.Method,
		EncryptedCredentials: r.EncryptedCredentials, EncryptedConfiguration: r.EncryptedConfiguration, Version: r.Version,
		OrgID: r.OrgID, ProjectID: projectID, GatewayID: r.GatewayID, GatewayPoolID: r.GatewayPoolID,
		IsPlatformManagedCredentials: r.IsPlatformManagedCredentials, IsAutoRotationEnabled: r.IsAutoRotationEnabled,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query app connections").WithErrf("appconnection.%s: %w", op, err)
}

func hasCode(err error, code string) (*pgconn.PgError, bool) {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == code {
		return pgErr, true
	}
	return nil, false
}

// nameTaken answers 400, as the API always has.
func nameTaken(name string) error {
	return errutil.BadRequest(`An App Connection with the name "%s" already exists`, name)
}

func one(rows pgx.Rows, queryErr error) (*models.AppConnection, error) {
	if queryErr != nil {
		return nil, queryErr
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, err
	}
	return r.model(), nil
}

func many(rows pgx.Rows, queryErr error, op string) ([]*models.AppConnection, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr(op, err)
	}
	connections := make([]*models.AppConnection, len(found))
	for i := range found {
		connections[i] = found[i].model()
	}
	return connections, nil
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.AppConnection, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+` FROM app_connections c WHERE c.id = @id`, pgx.NamedArgs{"id": id})
	connection, err := one(rows, err)
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	return connection, nil
}

func (s *postgres) FindByIDs(ctx context.Context, ids []uuid.UUID, filter Filter) ([]*models.AppConnection, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	query := `SELECT ` + columns + ` FROM app_connections c WHERE c.id = ANY(@ids)`
	args := pgx.NamedArgs{"ids": ids}
	if filter.OrgID != uuid.Nil {
		query += ` AND c."orgId" = @orgId`
		args["orgId"] = filter.OrgID
	}
	if filter.Provider != "" {
		query += ` AND c.app = @app`
		args["app"] = string(filter.Provider)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query, args)
	return many(rows, err, "FindByIDs")
}

func (s *postgres) FindByName(ctx context.Context, name string, orgID uuid.UUID, projectID string) (*models.AppConnection, error) {
	query := `SELECT ` + columns + ` FROM app_connections c WHERE c.name = @name AND c."orgId" = @orgId AND c."projectId" IS NULL LIMIT 1`
	if projectID != "" {
		query = `SELECT ` + columns + ` FROM app_connections c WHERE c.name = @name AND c."projectId" = @projectId LIMIT 1`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query, pgx.NamedArgs{"name": name, "orgId": orgID, "projectId": projectID})
	connection, err := one(rows, err)
	if err != nil {
		return nil, dbErr("FindByName", err)
	}
	return connection, nil
}

func (s *postgres) ListByProvider(ctx context.Context, provider models.Provider, scope ListScope) ([]*models.AppConnection, error) {
	query := `SELECT ` + columns + ` FROM app_connections c WHERE c.app = @app AND c."orgId" = @orgId AND c."projectId" IS NULL`
	if scope.ProjectID != "" {
		query = `SELECT ` + columns + ` FROM app_connections c WHERE c.app = @app AND c."projectId" = @projectId`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query,
		pgx.NamedArgs{"app": string(provider), "orgId": scope.OrgID, "projectId": scope.ProjectID})
	return many(rows, err, "ListByProvider")
}

type listingRow struct {
	row
	ProjectName                  *string         `db:"projectName"`
	ProjectType                  *string         `db:"projectType"`
	ProjectSlug                  *string         `db:"projectSlug"`
	RotationID                   *uuid.UUID      `db:"rotationId"`
	RotationInterval             *int            `db:"rotationInterval"`
	RotateAtUTC                  json.RawMessage `db:"rotateAtUtc"`
	RotationStatus               *string         `db:"rotationStatus"`
	NextRotationAt               *time.Time      `db:"nextRotationAt"`
	EncryptedLastRotationMessage []byte          `db:"encryptedLastRotationMessage"`
}

// rotation is nil when the connection has no schedule or the stored one does not parse, so every
// read treats a broken schedule as absent.
func (r *listingRow) rotation() *models.RotationSummary {
	if r.RotationID == nil || r.RotationInterval == nil || r.RotationStatus == nil {
		return nil
	}
	var at struct {
		Hours   *int `json:"hours"`
		Minutes *int `json:"minutes"`
	}
	if err := json.Unmarshal(r.RotateAtUTC, &at); err != nil || at.Hours == nil || at.Minutes == nil {
		return nil
	}
	if *r.RotationInterval < 1 || *r.RotationInterval > 365 || *at.Hours < 0 || *at.Hours > 23 || *at.Minutes < 0 || *at.Minutes > 59 {
		return nil
	}
	return &models.RotationSummary{
		RotationInterval: *r.RotationInterval, RotateAtUTCHours: *at.Hours, RotateAtUTCMinutes: *at.Minutes,
		RotationStatus: models.RotationStatus(*r.RotationStatus), NextRotationAt: r.NextRotationAt,
		EncryptedLastRotationMessage: r.EncryptedLastRotationMessage,
	}
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (s *postgres) ListWithDetails(ctx context.Context, scope ListScope, provider models.Provider) ([]models.Listing, error) {
	query := `
		SELECT ` + columns + `, p.name AS "projectName", p.type AS "projectType", p.slug AS "projectSlug",
		       r.id AS "rotationId", r."rotationInterval", r."rotateAtUtc", r."rotationStatus", r."nextRotationAt",
		       r."encryptedLastRotationMessage"
		FROM app_connections c
		LEFT JOIN projects p ON c."projectId" = p.id
		LEFT JOIN app_connection_credential_rotations r ON c.id = r."connectionId"
		WHERE p."deleteAfter" IS NULL`
	args := pgx.NamedArgs{}
	if scope.ProjectID != "" {
		query += ` AND c."projectId" = @projectId`
		args["projectId"] = scope.ProjectID
	} else {
		query += ` AND c."orgId" = @orgId`
		args["orgId"] = scope.OrgID
	}
	if provider != "" {
		query += ` AND c.app = @app`
		args["app"] = string(provider)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query, args)
	if err != nil {
		return nil, dbErr("ListWithDetails", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[listingRow])
	if err != nil {
		return nil, dbErr("ListWithDetails", err)
	}
	listings := make([]models.Listing, len(found))
	for i := range found {
		r := &found[i]
		listings[i] = models.Listing{Connection: r.model(), Rotation: r.rotation()}
		if r.ProjectID != nil {
			listings[i].Project = &models.ProjectSummary{
				ID: *r.ProjectID, Name: deref(r.ProjectName), Type: deref(r.ProjectType), Slug: deref(r.ProjectSlug),
			}
		}
	}
	return listings, nil
}

// Insert lets the database set the timestamps, so they follow its clock and not the pod's.
func (s *postgres) Insert(ctx context.Context, connection *models.AppConnection) (*models.AppConnection, error) {
	rec := connection.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO app_connections AS c (id, name, description, app, method, "encryptedCredentials", "encryptedConfiguration",
			version, "orgId", "projectId", "gatewayId", "gatewayPoolId", "isPlatformManagedCredentials", "isAutoRotationEnabled")
		VALUES (@id, @name, @description, @app, @method, @encryptedCredentials, @encryptedConfiguration,
			@version, @orgId, @projectId, @gatewayId, @gatewayPoolId, @isPlatformManagedCredentials, @isAutoRotationEnabled)
		RETURNING `+columns, pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "description": rec.Description, "app": string(rec.App), "method": rec.Method,
		"encryptedCredentials": rec.EncryptedCredentials, "encryptedConfiguration": rec.EncryptedConfiguration,
		"version": rec.Version, "orgId": rec.OrgID, "projectId": nullable(rec.ProjectID), "gatewayId": rec.GatewayID,
		"gatewayPoolId": rec.GatewayPoolID, "isPlatformManagedCredentials": rec.IsPlatformManagedCredentials,
		"isAutoRotationEnabled": rec.IsAutoRotationEnabled,
	})
	created, err := one(rows, err)
	if err != nil {
		if _, taken := hasCode(err, uniqueViolation); taken {
			return nil, nameTaken(rec.Name)
		}
		return nil, dbErr("Insert", err)
	}
	return created, nil
}

func (s *postgres) Save(ctx context.Context, connection *models.AppConnection, ifCredentials []byte) (*models.AppConnection, error) {
	rec := connection.Record()
	// orgId is always written so even a save with no changes bumps updatedAt.
	sets := []string{`"orgId" = @orgId`, `"updatedAt" = now()`}
	args := pgx.NamedArgs{"id": rec.ID, "orgId": rec.OrgID}
	values := map[models.Field]any{
		models.FieldName: rec.Name, models.FieldDescription: rec.Description,
		models.FieldEncryptedCredentials: rec.EncryptedCredentials, models.FieldEncryptedConfiguration: rec.EncryptedConfiguration,
		models.FieldGatewayID: rec.GatewayID, models.FieldGatewayPoolID: rec.GatewayPoolID,
		models.FieldIsPlatformManagedCredentials: rec.IsPlatformManagedCredentials,
		models.FieldIsAutoRotationEnabled:        rec.IsAutoRotationEnabled,
	}
	for field, value := range values {
		if connection.Changed(field) {
			sets = append(sets, `"`+string(field)+`" = @`+string(field))
			args[string(field)] = value
		}
	}
	query := `UPDATE app_connections AS c SET ` + strings.Join(sets, ", ") + ` WHERE c.id = @id`
	if ifCredentials != nil {
		query += ` AND c."encryptedCredentials" = @ifCredentials`
		args["ifCredentials"] = ifCredentials
	}
	rows, err := s.conn.Writer().Query(ctx, query+` RETURNING `+columns, args)
	saved, err := one(rows, err)
	if err != nil {
		if _, taken := hasCode(err, uniqueViolation); taken {
			return nil, nameTaken(rec.Name)
		}
		return nil, dbErr("Save", err)
	}
	return saved, nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.AppConnection, error) {
	// Check deferred foreign keys now, so an in-use connection fails here and the caller can say what uses it.
	if _, err := s.conn.Writer().Exec(ctx, `SET CONSTRAINTS ALL IMMEDIATE`); err != nil {
		return nil, dbErr("Delete", err)
	}
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM app_connections AS c WHERE c.id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
	deleted, err := one(rows, err)
	if err != nil {
		if pgErr, blocked := hasCode(err, foreignKeyViolation); blocked {
			message, known := deleteBlockers[pgErr.ConstraintName]
			if !known {
				message = inUseMessage
			}
			return nil, errutil.BadRequest("%s", message).WithErr(err)
		}
		return nil, dbErr("Delete", err)
	}
	return deleted, nil
}

func (s *postgres) LockForUpdate(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `SELECT id FROM app_connections WHERE id = @id FOR UPDATE`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("LockForUpdate", err)
	}
	return nil
}

func (s *postgres) LockExistingForKeyShare(ctx context.Context, ids []uuid.UUID) ([]uuid.UUID, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT id FROM app_connections WHERE id = ANY(@ids) ORDER BY id FOR KEY SHARE`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, dbErr("LockExistingForKeyShare", err)
	}
	existing, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, dbErr("LockExistingForKeyShare", err)
	}
	return existing, nil
}

func gatewayCondition(target GatewayTarget) (string, uuid.UUID) {
	if target.GatewayID != uuid.Nil {
		return `c."gatewayId" = @target`, target.GatewayID
	}
	return `c."gatewayPoolId" = @target`, target.GatewayPoolID
}

func (s *postgres) ListByGateway(ctx context.Context, target GatewayTarget) ([]models.GatewayConnection, error) {
	condition, id := gatewayCondition(target)
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT c.id, c.name, c.app, c."projectId", p.name
		FROM app_connections c LEFT JOIN projects p ON c."projectId" = p.id
		WHERE `+condition, pgx.NamedArgs{"target": id})
	if err != nil {
		return nil, dbErr("ListByGateway", err)
	}
	connections, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.GatewayConnection, error) {
		var c models.GatewayConnection
		var app string
		var projectID, projectName *string
		err := r.Scan(&c.ID, &c.Name, &app, &projectID, &projectName)
		c.App, c.ProjectID, c.ProjectName = models.Provider(app), deref(projectID), deref(projectName)
		return c, err
	})
	if err != nil {
		return nil, dbErr("ListByGateway", err)
	}
	return connections, nil
}

func (s *postgres) count(ctx context.Context, from pgtx.ReadFrom, op, query string, args pgx.NamedArgs) (int, error) {
	var count int
	if err := s.conn.Reader(from).QueryRow(ctx, query, args).Scan(&count); err != nil {
		return 0, dbErr(op, err)
	}
	return count, nil
}

func (s *postgres) CountByGateway(ctx context.Context, target GatewayTarget) (int, error) {
	condition, id := gatewayCondition(target)
	return s.count(ctx, pgtx.Replica, "CountByGateway", `SELECT count(c.id) FROM app_connections c WHERE `+condition, pgx.NamedArgs{"target": id})
}

func (s *postgres) CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error) {
	return s.count(ctx, pgtx.Primary, "CountInOrgTree", `
		SELECT count(c.id) FROM app_connections c
		LEFT JOIN projects p ON c."projectId" = p.id
		WHERE c."orgId" IN (SELECT id FROM organizations WHERE id = @rootOrgId OR "rootOrgId" = @rootOrgId)
		  AND p."deleteAfter" IS NULL`, pgx.NamedArgs{"rootOrgId": rootOrgID})
}

func (s *postgres) CountByProject(ctx context.Context, projectID string) (int, error) {
	return s.count(ctx, pgtx.Primary, "CountByProject", `SELECT count(id) FROM app_connections WHERE "projectId" = @projectId`,
		pgx.NamedArgs{"projectId": projectID})
}

func (s *postgres) LinkGitHubApp(ctx context.Context, connectionID uuid.UUID, gitHubAppID *uuid.UUID) error {
	if gitHubAppID == nil {
		if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM github_app_connections WHERE "appConnectionId" = @connectionId`,
			pgx.NamedArgs{"connectionId": connectionID}); err != nil {
			return dbErr("LinkGitHubApp", err)
		}
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO github_app_connections ("appConnectionId", "githubAppId") VALUES (@connectionId, @gitHubAppId)
		ON CONFLICT ("appConnectionId") DO UPDATE SET "githubAppId" = EXCLUDED."githubAppId"`,
		pgx.NamedArgs{"connectionId": connectionID, "gitHubAppId": *gitHubAppID})
	if err != nil {
		// The app was deleted after the request checked it.
		if _, gone := hasCode(err, foreignKeyViolation); gone {
			return errutil.BadRequest("The selected GitHub App no longer exists. Please try again.").WithErr(err)
		}
		return dbErr("LinkGitHubApp", err)
	}
	return nil
}

func (s *postgres) CountConnectionsPerGitHubApp(ctx context.Context, orgID uuid.UUID) (map[uuid.UUID]int, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT l."githubAppId", count(l.id)
		FROM github_app_connections l JOIN app_connections c ON l."appConnectionId" = c.id
		WHERE c."orgId" = @orgId GROUP BY l."githubAppId"`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, dbErr("CountConnectionsPerGitHubApp", err)
	}
	defer rows.Close()
	counts := map[uuid.UUID]int{}
	for rows.Next() {
		var appID uuid.UUID
		var count int
		if err := rows.Scan(&appID, &count); err != nil {
			return nil, dbErr("CountConnectionsPerGitHubApp", err)
		}
		counts[appID] = count
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("CountConnectionsPerGitHubApp", err)
	}
	unlinked, err := s.count(ctx, pgtx.Replica, "CountConnectionsPerGitHubApp", `
		SELECT count(c.id) FROM app_connections c
		WHERE c."orgId" = @orgId AND c.app = 'github' AND c.method = 'github-app'
		  AND NOT EXISTS (SELECT 1 FROM github_app_connections l WHERE l."appConnectionId" = c.id)`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, err
	}
	counts[uuid.Nil] = unlinked
	return counts, nil
}
