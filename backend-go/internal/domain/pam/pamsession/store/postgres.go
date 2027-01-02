package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the pam_sessions table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const sessionColumns = `s.id, s."projectId", s."accountId", s."accountType", s."accountName", s."resourceName",
	s."folderName", s."userId", s."identityId", s."actorName", s."actorEmail", s."actorIp", s."actorUserAgent",
	s.status, s."expiresAt", s."startedAt", s."endedAt", s."createdAt", s."updatedAt", s."accessMethod",
	s.reason, s."gatewayId", s."selectedHost", s."encryptedSessionKey", s."gatewayUploadTokenHash"`

const listedColumns = sessionColumns + `, g.name AS "gatewayName", g."identityId" AS "gatewayIdentityId"`

// pamProjectsInOrgTree selects the live PAM projects of an org and its sub-orgs; resource caps are
// counted across the whole tree.
const pamProjectsInOrgTree = `SELECT p.id FROM projects p WHERE p.type = 'pam' AND p."deleteAfter" IS NULL
	AND p."orgId" IN (SELECT o.id FROM organizations o WHERE o.id = @rootOrgId OR o."rootOrgId" = @rootOrgId)`

type sessionRow struct {
	ID                     uuid.UUID  `db:"id"`
	ProjectID              string     `db:"projectId"`
	AccountID              *uuid.UUID `db:"accountId"`
	AccountType            string     `db:"accountType"`
	AccountName            string     `db:"accountName"`
	ResourceName           *string    `db:"resourceName"`
	FolderName             *string    `db:"folderName"`
	UserID                 *uuid.UUID `db:"userId"`
	IdentityID             *uuid.UUID `db:"identityId"`
	ActorName              string     `db:"actorName"`
	ActorEmail             string     `db:"actorEmail"`
	ActorIP                string     `db:"actorIp"`
	ActorUserAgent         string     `db:"actorUserAgent"`
	Status                 string     `db:"status"`
	ExpiresAt              time.Time  `db:"expiresAt"`
	StartedAt              *time.Time `db:"startedAt"`
	EndedAt                *time.Time `db:"endedAt"`
	CreatedAt              time.Time  `db:"createdAt"`
	UpdatedAt              time.Time  `db:"updatedAt"`
	AccessMethod           *string    `db:"accessMethod"`
	Reason                 *string    `db:"reason"`
	GatewayID              *uuid.UUID `db:"gatewayId"`
	SelectedHost           *string    `db:"selectedHost"`
	EncryptedSessionKey    []byte     `db:"encryptedSessionKey"`
	GatewayUploadTokenHash []byte     `db:"gatewayUploadTokenHash"`
}

func (r *sessionRow) model() *models.Session {
	return models.Restore(models.Record{
		ID: r.ID, ProjectID: r.ProjectID, AccountID: r.AccountID, AccountType: r.AccountType,
		AccountName: r.AccountName, ResourceName: r.ResourceName, FolderName: r.FolderName,
		UserID: r.UserID, IdentityID: r.IdentityID, ActorName: r.ActorName, ActorEmail: r.ActorEmail,
		ActorIP: r.ActorIP, ActorUserAgent: r.ActorUserAgent, Status: models.Status(r.Status),
		ExpiresAt: r.ExpiresAt, StartedAt: r.StartedAt, EndedAt: r.EndedAt, CreatedAt: r.CreatedAt,
		UpdatedAt: r.UpdatedAt, AccessMethod: r.AccessMethod, Reason: r.Reason, GatewayID: r.GatewayID,
		SelectedHost: r.SelectedHost, EncryptedSessionKey: r.EncryptedSessionKey,
		GatewayUploadTokenHash: r.GatewayUploadTokenHash,
	})
}

type listedRow struct {
	sessionRow
	FolderID          *uuid.UUID `db:"folderId"`
	GatewayName       *string    `db:"gatewayName"`
	GatewayIdentityID *uuid.UUID `db:"gatewayIdentityId"`
}

func (r *listedRow) listed() models.Listed {
	return models.Listed{
		Session: r.sessionRow.model(), FolderID: r.FolderID,
		GatewayName: r.GatewayName, GatewayIdentityID: r.GatewayIdentityID,
	}
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query PAM sessions").WithErrf("%s: %w", op, err)
}

func oneSession(rows pgx.Rows, queryErr error, op string) (*models.Session, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[sessionRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return r.model(), nil
}

func (s *postgres) Create(ctx context.Context, session *models.Session) (*models.Session, error) {
	rec := session.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO pam_sessions AS s (id, "projectId", "accountId", "accountType", "accountName", "folderName",
			"userId", "identityId", "actorName", "actorEmail", "actorIp", "actorUserAgent", status, "expiresAt",
			"startedAt", "accessMethod", reason, "gatewayId", "selectedHost")
		VALUES (@id, @projectId, @accountId, @accountType, @accountName, @folderName, @userId, @identityId,
			@actorName, @actorEmail, @actorIp, @actorUserAgent, @status, @expiresAt, @startedAt, @accessMethod,
			@reason, @gatewayId, @selectedHost)
		RETURNING `+sessionColumns, pgx.NamedArgs{
		"id": rec.ID, "projectId": rec.ProjectID, "accountId": rec.AccountID, "accountType": rec.AccountType,
		"accountName": rec.AccountName, "folderName": rec.FolderName, "userId": rec.UserID,
		"identityId": rec.IdentityID, "actorName": rec.ActorName, "actorEmail": rec.ActorEmail,
		"actorIp": rec.ActorIP, "actorUserAgent": rec.ActorUserAgent, "status": string(rec.Status),
		"expiresAt": rec.ExpiresAt, "startedAt": rec.StartedAt, "accessMethod": rec.AccessMethod,
		"reason": rec.Reason, "gatewayId": rec.GatewayID, "selectedHost": rec.SelectedHost,
	})
	return oneSession(rows, err, "pamsession.Create")
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Listed, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+listedColumns+`, NULL::uuid AS "folderId"
		FROM pam_sessions s LEFT JOIN gateways_v2 g ON g.id = s."gatewayId"
		WHERE s.id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("pamsession.FindByID", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[listedRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("pamsession.FindByID", err)
	}
	listed := r.listed()
	return &listed, nil
}

func (s *postgres) FindByIDFromPrimary(ctx context.Context, id uuid.UUID) (*models.Session, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx,
		`SELECT `+sessionColumns+` FROM pam_sessions s WHERE s.id = @id`, pgx.NamedArgs{"id": id})
	return oneSession(rows, err, "pamsession.FindByIDFromPrimary")
}

func (s *postgres) ListAccessible(ctx context.Context, projectID string, f ListFilter) ([]models.Listed, int, error) {
	if len(f.FolderIDs) == 0 && len(f.AccountIDs) == 0 && !f.IncludeOrphaned {
		return []models.Listed{}, 0, nil
	}
	args := pgx.NamedArgs{
		"projectId": projectID, "folderIds": f.FolderIDs, "accountIds": f.AccountIDs,
		"includeOrphaned": f.IncludeOrphaned, "search": nil, "status": nil,
	}
	if f.Search != "" {
		args["search"] = "%" + sqlfilter.EscapeLike(f.Search) + "%"
	}
	if f.Status != nil {
		args["status"] = string(*f.Status)
	}
	const from = `
		FROM pam_sessions s LEFT JOIN pam_accounts a ON a.id = s."accountId"`
	const where = `
		WHERE s."projectId" = @projectId
		AND (a."folderId" = ANY(@folderIds::uuid[]) OR s."accountId" = ANY(@accountIds::uuid[])
			OR (@includeOrphaned AND s."accountId" IS NULL))
		AND (@search::text IS NULL OR s."accountName" ILIKE @search OR s."actorName" ILIKE @search
			OR s."actorEmail" ILIKE @search OR s."folderName" ILIKE @search)
		AND (@status::text IS NULL OR s.status = @status)`

	var total int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(s.id)`+from+where, args).Scan(&total); err != nil {
		return nil, 0, dbErr("pamsession.ListAccessible count", err)
	}
	page := ""
	if f.Limit > 0 {
		args["limit"] = f.Limit
		page += ` LIMIT @limit`
	}
	if f.Offset > 0 {
		args["offset"] = f.Offset
		page += ` OFFSET @offset`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+listedColumns+`, a."folderId" AS "folderId"`+
		from+` LEFT JOIN gateways_v2 g ON g.id = s."gatewayId"`+where+` ORDER BY s."createdAt" DESC`+page, args)
	if err != nil {
		return nil, 0, dbErr("pamsession.ListAccessible", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[listedRow])
	if err != nil {
		return nil, 0, dbErr("pamsession.ListAccessible", err)
	}
	sessions := make([]models.Listed, 0, len(found))
	for i := range found {
		sessions = append(sessions, found[i].listed())
	}
	return sessions, total, nil
}

func (s *postgres) ListLiveByOrgsAndUsers(ctx context.Context, orgIDs, userIDs []uuid.UUID) ([]*models.Session, error) {
	if len(orgIDs) == 0 || len(userIDs) == 0 {
		return []*models.Session{}, nil
	}
	rows, err := s.conn.Writer().Query(ctx, `
		SELECT `+sessionColumns+` FROM pam_sessions s JOIN projects p ON p.id = s."projectId"
		WHERE p."orgId" = ANY(@orgIds::uuid[]) AND s."userId" = ANY(@userIds::uuid[])
		AND s.status IN ('active', 'starting')`, pgx.NamedArgs{"orgIds": orgIDs, "userIds": userIDs})
	return manySessions(rows, err, "pamsession.ListLiveByOrgsAndUsers")
}

func manySessions(rows pgx.Rows, queryErr error, op string) ([]*models.Session, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[sessionRow])
	if err != nil {
		return nil, dbErr(op, err)
	}
	sessions := make([]*models.Session, 0, len(found))
	for i := range found {
		sessions = append(sessions, found[i].model())
	}
	return sessions, nil
}

func (s *postgres) Activate(ctx context.Context, id uuid.UUID) (*models.Session, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE pam_sessions s SET status = 'active', "startedAt" = now()
		WHERE s.id = @id AND s.status = 'starting' RETURNING `+sessionColumns, pgx.NamedArgs{"id": id})
	return oneSession(rows, err, "pamsession.Activate")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM pam_sessions WHERE id = $1`, id); err != nil {
		return errutil.DatabaseErr("Failed to delete PAM session").WithErrf("pamsession.Delete(session=%s): %w", id, err)
	}
	return nil
}

func (s *postgres) End(ctx context.Context, id uuid.UUID) (*models.Session, error) {
	return s.finish(ctx, id, models.StatusEnded, "pamsession.End")
}

func (s *postgres) Terminate(ctx context.Context, id uuid.UUID) (*models.Session, error) {
	return s.finish(ctx, id, models.StatusTerminated, "pamsession.Terminate")
}

func (s *postgres) finish(ctx context.Context, id uuid.UUID, status models.Status, op string) (*models.Session, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE pam_sessions s SET status = @status, "endedAt" = now()
		WHERE s.id = @id AND s.status IN ('active', 'starting') RETURNING `+sessionColumns,
		pgx.NamedArgs{"id": id, "status": string(status)})
	return oneSession(rows, err, op)
}

// ClaimRecordingSecrets is one statement on the primary so a caller that loses the race still reads
// the winner's key; a follow-up read could hit a lagging replica.
func (s *postgres) ClaimRecordingSecrets(ctx context.Context, id uuid.UUID, encryptedKey, uploadTokenHash []byte) ([]byte, bool, error) {
	var stored []byte
	err := s.conn.Writer().QueryRow(ctx, `
		UPDATE pam_sessions SET
			"encryptedSessionKey" = COALESCE("encryptedSessionKey", @key),
			"gatewayUploadTokenHash" = CASE WHEN "encryptedSessionKey" IS NULL THEN @hash ELSE "gatewayUploadTokenHash" END
		WHERE id = @id RETURNING "encryptedSessionKey"`,
		pgx.NamedArgs{"id": id, "key": encryptedKey, "hash": uploadTokenHash}).Scan(&stored)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, dbErr("pamsession.ClaimRecordingSecrets", err)
	}
	return stored, true, nil
}

func (s *postgres) count(ctx context.Context, from pgtx.ReadFrom, sql string, args pgx.NamedArgs, op string) (int, error) {
	q := s.conn.Writer()
	if from == pgtx.Replica {
		q = s.conn.Reader(pgtx.Replica)
	}
	var n int
	if err := q.QueryRow(ctx, sql, args).Scan(&n); err != nil {
		return 0, dbErr(op, err)
	}
	return n, nil
}

func (s *postgres) CountLiveWebSessions(ctx context.Context, userID uuid.UUID, projectID string) (int, error) {
	return s.count(ctx, pgtx.Replica, `SELECT count(id) FROM pam_sessions WHERE "userId" = @userId
		AND "projectId" = @projectId AND "accessMethod" = 'web' AND status IN ('starting', 'active')`,
		pgx.NamedArgs{"userId": userID, "projectId": projectID}, "pamsession.CountLiveWebSessions")
}

func (s *postgres) EndExpiredWebSessions(ctx context.Context, userID uuid.UUID, projectID string) (int, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		UPDATE pam_sessions SET status = 'ended', "endedAt" = now()
		WHERE "userId" = @userId AND "projectId" = @projectId AND "accessMethod" = 'web'
		AND status IN ('active', 'starting') AND "expiresAt" < now()`,
		pgx.NamedArgs{"userId": userID, "projectId": projectID})
	if err != nil {
		return 0, dbErr("pamsession.EndExpiredWebSessions", err)
	}
	return int(tag.RowsAffected()), nil
}

// The caps below guard a launch, so they count on the primary.

func (s *postgres) CountLiveCLISessionsForOwner(ctx context.Context, owner models.Owner, rootOrgID uuid.UUID) (int, error) {
	column := `"userId"`
	if owner.Kind == models.OwnerIdentity {
		column = `"identityId"`
	}
	return s.count(ctx, pgtx.Primary, `SELECT count(id) FROM pam_sessions WHERE `+column+` = @ownerId
		AND "accessMethod" = 'cli' AND "projectId" IN (`+pamProjectsInOrgTree+`)
		AND status IN ('starting', 'active') AND "expiresAt" > now()`,
		pgx.NamedArgs{"ownerId": owner.ID, "rootOrgId": rootOrgID}, "pamsession.CountLiveCLISessionsForOwner")
}

// CountLivePostgresRecordingInOrgTree counts live gateway sessions whose recording lands in Postgres:
// the template picks Postgres, or it picks an external backend that lacks a connection or location
// (uploads then fall back to Postgres), or the account has no template.
func (s *postgres) CountLivePostgresRecordingInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error) {
	return s.count(ctx, pgtx.Primary, `
		SELECT count(s.id) FROM pam_sessions s
		LEFT JOIN pam_accounts a ON a.id = s."accountId"
		LEFT JOIN pam_account_templates t ON t.id = a."templateId"
		WHERE s."projectId" IN (`+pamProjectsInOrgTree+`)
		AND s.status IN ('starting', 'active') AND s."expiresAt" > now() AND s."gatewayId" IS NOT NULL
		AND (t.id IS NULL
			OR coalesce(t.settings->>'recordingStorageBackend', 'postgres') = 'postgres'
			OR coalesce(a."recordingConnectionId", t."recordingConnectionId") IS NULL
			OR (t.settings->>'recordingStorageBackend' = 'aws-s3'
				AND coalesce(a."settingsOverrides"->'recordingS3Config', t.settings->'recordingS3Config') IS NULL)
			OR (t.settings->>'recordingStorageBackend' = 'azure-blob'
				AND coalesce(a."settingsOverrides"->'recordingAzureBlobConfig', t.settings->'recordingAzureBlobConfig') IS NULL))`,
		pgx.NamedArgs{"rootOrgId": rootOrgID}, "pamsession.CountLivePostgresRecordingInOrgTree")
}
