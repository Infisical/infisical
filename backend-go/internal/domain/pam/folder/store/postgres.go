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

	"github.com/infisical/api/internal/domain/pam/folder/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

const (
	uniqueViolation    = "23505"
	folderResourceType = "pam-folder"
	folderColumns      = `f.id, f."projectId", f.name, f.description, f."createdAt", f."updatedAt"`
)

// accountAccessible is the TS accountAccessibilitySql over pam_accounts a and pam_account_templates t: the account
// can reach a gateway, has a credential when its type needs one, and Windows accounts have a recording destination.
const accountAccessible = `(
	(t.type IN ('aws-iam') OR a."gatewayId" IS NOT NULL OR a."gatewayPoolId" IS NOT NULL
		OR t."gatewayId" IS NOT NULL OR t."gatewayPoolId" IS NOT NULL)
	AND (t.type IN ('redis', 'clickhouse') OR a."credentialConfigured" = true)
	AND (t.type NOT IN ('windows', 'windows-ad') OR (
		(a."recordingConnectionId" IS NOT NULL OR t."recordingConnectionId" IS NOT NULL)
		AND ((t.settings->>'recordingStorageBackend' = 'aws-s3'
				AND COALESCE(a."settingsOverrides"->'recordingS3Config', t.settings->'recordingS3Config') IS NOT NULL)
			OR (t.settings->>'recordingStorageBackend' = 'azure-blob'
				AND COALESCE(a."settingsOverrides"->'recordingAzureBlobConfig', t.settings->'recordingAzureBlobConfig') IS NOT NULL))))
)`

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(message, op string, err error) error {
	return errutil.DatabaseErr("%s", message).WithErrf("%s: %w", op, err)
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == uniqueViolation
}

func scanFolder(row pgx.Row, extra ...any) (*models.Folder, error) {
	var f models.Folder
	dest := append([]any{&f.ID, &f.ProjectID, &f.Name, &f.Description, &f.CreatedAt, &f.UpdatedAt}, extra...)
	if err := row.Scan(dest...); err != nil {
		return nil, err
	}
	return &f, nil
}

func (s *postgres) one(ctx context.Context, q pg.Querier, op, sql string, args pgx.NamedArgs) (*models.Folder, error) {
	f, err := scanFolder(q.QueryRow(ctx, sql, args))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("Failed to find PAM folder", op, err)
	}
	return f, nil
}

func (s *postgres) Find(ctx context.Context, id uuid.UUID) (*models.Folder, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Replica), "pamfolder.Find",
		`SELECT `+folderColumns+` FROM pam_folders f WHERE f.id = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgres) List(ctx context.Context, projectID string, filter ListFilter) ([]models.Listed, error) {
	args := pgx.NamedArgs{"projectId": projectID}
	var visible []string
	if len(filter.FolderIDs) > 0 {
		visible = append(visible, `f.id::text = ANY(@folderIds)`)
		args["folderIds"] = filter.FolderIDs
	}
	if len(filter.AccountIDs) > 0 {
		visible = append(visible, `a.id::text = ANY(@accountIds)`)
		args["accountIds"] = filter.AccountIDs
	}
	where := `f."projectId" = @projectId`
	if len(visible) > 0 {
		where += ` AND (` + strings.Join(visible, " OR ") + `)`
	}
	if filter.Search != "" {
		where += ` AND f.name ILIKE @search`
		args["search"] = "%" + sqlfilter.EscapeLike(filter.Search) + "%"
	}
	count := `COUNT(a.id)::int`
	if filter.OnlyAccessible {
		count = `(COUNT(a.id) FILTER (WHERE ` + accountAccessible + `))::int`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+folderColumns+`, `+count+`
		FROM pam_folders f
		LEFT JOIN pam_accounts a ON a."folderId" = f.id
		LEFT JOIN pam_account_templates t ON a."templateId" = t.id
		WHERE `+where+`
		GROUP BY f.id ORDER BY f.name ASC`, args)
	if err != nil {
		return nil, dbErr("Failed to list PAM folders", "pamfolder.List", err)
	}
	defer rows.Close()
	folders := []models.Listed{}
	for rows.Next() {
		var n int
		f, err := scanFolder(rows, &n)
		if err != nil {
			return nil, dbErr("Failed to list PAM folders", "pamfolder.List", err)
		}
		folders = append(folders, models.Listed{Folder: *f, AccountCount: n})
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("Failed to list PAM folders", "pamfolder.List", err)
	}
	return folders, nil
}

func (s *postgres) CountAccounts(ctx context.Context, folderID uuid.UUID) (int, error) {
	var n int
	// Primary: the count guards a delete.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT COUNT(id)::int FROM pam_accounts WHERE "folderId" = @id`,
		pgx.NamedArgs{"id": folderID}).Scan(&n)
	if err != nil {
		return 0, dbErr("Failed to count PAM folder accounts", "pamfolder.CountAccounts", err)
	}
	return n, nil
}

func (s *postgres) CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error) {
	var n int
	// Primary: the count guards a create.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT COUNT(id)::int FROM pam_folders WHERE "projectId" IN (
			SELECT p.id FROM projects p WHERE p.type = 'pam' AND p."deleteAfter" IS NULL
			AND p."orgId" IN (SELECT o.id FROM organizations o WHERE o.id = @rootOrgId OR o."rootOrgId" = @rootOrgId))`,
		pgx.NamedArgs{"rootOrgId": rootOrgID}).Scan(&n)
	if err != nil {
		return 0, dbErr("Failed to count PAM folders", "pamfolder.CountInOrgTree", err)
	}
	return n, nil
}

func (s *postgres) Create(ctx context.Context, projectID, name string, description *string) (*models.Folder, error) {
	return s.one(ctx, s.conn.Writer(), "pamfolder.Create", `INSERT INTO pam_folders AS f ("projectId", name, description)
		VALUES (@projectId, @name, @description) ON CONFLICT ("projectId", name) DO NOTHING RETURNING `+folderColumns,
		pgx.NamedArgs{"projectId": projectID, "name": name, "description": description})
}

func (s *postgres) Update(ctx context.Context, id uuid.UUID, change models.Update) (*models.Folder, bool, error) {
	sets := []string{`"updatedAt" = NOW()`}
	args := pgx.NamedArgs{"id": id}
	if change.Name != nil {
		sets = append(sets, `name = @name`)
		args["name"] = *change.Name
	}
	if change.Description != nil || change.ClearDescription {
		sets = append(sets, `description = @description`)
		args["description"] = change.Description
	}
	f, err := scanFolder(s.conn.Writer().QueryRow(ctx, `UPDATE pam_folders AS f SET `+strings.Join(sets, ", ")+
		` WHERE f.id = @id RETURNING `+folderColumns, args))
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return nil, false, nil
	case isUniqueViolation(err):
		return nil, true, nil
	case err != nil:
		return nil, false, dbErr("Failed to update PAM folder", "pamfolder.Update", err)
	}
	return f, false, nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Folder, error) {
	return s.one(ctx, s.conn.Writer(), "pamfolder.Delete",
		`DELETE FROM pam_folders AS f WHERE f.id = @id RETURNING `+folderColumns, pgx.NamedArgs{"id": id})
}

const memberRoles = `COALESCE((SELECT json_agg(json_build_object('role', mr.role, 'isTemporary', mr."isTemporary",
	'endsAt', mr."temporaryAccessEndTime") ORDER BY mr."createdAt") FROM membership_roles mr WHERE mr."membershipId" = m.id), '[]')`

type roleRow struct {
	Role        string     `json:"role"`
	IsTemporary bool       `json:"isTemporary"`
	EndsAt      *time.Time `json:"endsAt"`
}

func actorColumn(actor Actor) (string, uuid.UUID) {
	if actor.UserID != nil {
		return `"actorUserId"`, *actor.UserID
	}
	return `"actorIdentityId"`, *actor.IdentityID
}

func (s *postgres) LockMember(ctx context.Context, projectID string, folderID uuid.UUID, actor Actor) (*Member, error) {
	column, actorID := actorColumn(actor)
	var (
		m   Member
		raw []byte
	)
	err := s.conn.Writer().QueryRow(ctx, `SELECT m.id, m."isActive", m."createdAt", `+memberRoles+` FROM memberships m
		WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId AND m."scopeResourceType" = @type
		AND m."scopeResourceId" = @folderId AND m.`+column+` = @actorId FOR UPDATE OF m`,
		pgx.NamedArgs{"projectId": projectID, "type": folderResourceType, "folderId": folderID.String(), "actorId": actorID}).
		Scan(&m.ID, &m.IsActive, &m.CreatedAt, &raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("Failed to lock PAM folder membership", "pamfolder.LockMember", err)
	}
	var roles []roleRow
	if err := json.Unmarshal(raw, &roles); err != nil {
		return nil, dbErr("Failed to lock PAM folder membership", "pamfolder.LockMember", err)
	}
	for _, r := range roles {
		m.Roles = append(m.Roles, Role(r))
	}
	return &m, nil
}

func (s *postgres) AddAdmin(ctx context.Context, orgID uuid.UUID, projectID string, folderID uuid.UUID, actor Actor) (*Member, error) {
	column, actorID := actorColumn(actor)
	var m Member
	err := s.conn.Writer().QueryRow(ctx, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", `+column+`, "isActive")
		VALUES ('resource', @orgId, @projectId, @type, @folderId, @actorId, true)
		ON CONFLICT DO NOTHING RETURNING id, "isActive", "createdAt"`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "type": folderResourceType, "folderId": folderID.String(), "actorId": actorID}).
		Scan(&m.ID, &m.IsActive, &m.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("Failed to add PAM folder admin", "pamfolder.AddAdmin", err)
	}
	if _, err := s.conn.Writer().Exec(ctx, `INSERT INTO membership_roles ("membershipId", role) VALUES (@id, 'admin')`,
		pgx.NamedArgs{"id": m.ID}); err != nil {
		return nil, dbErr("Failed to add PAM folder admin", "pamfolder.AddAdmin", err)
	}
	m.Roles = []Role{{Role: "admin"}}
	return &m, nil
}

func (s *postgres) MakeAdmin(ctx context.Context, membershipID uuid.UUID) error {
	args := pgx.NamedArgs{"id": membershipID}
	for _, sql := range []string{
		`DELETE FROM membership_roles WHERE "membershipId" = @id`,
		`INSERT INTO membership_roles ("membershipId", role) VALUES (@id, 'admin')`,
		`UPDATE memberships SET "isActive" = true, "updatedAt" = NOW() WHERE id = @id AND NOT "isActive"`,
	} {
		if _, err := s.conn.Writer().Exec(ctx, sql, args); err != nil {
			return dbErr("Failed to grant PAM folder admin", "pamfolder.MakeAdmin", err)
		}
	}
	return nil
}

func (s *postgres) DeleteMembers(ctx context.Context, folderID uuid.UUID) error {
	args := pgx.NamedArgs{"type": folderResourceType, "folderId": folderID.String()}
	const members = `SELECT id FROM memberships WHERE scope = 'resource' AND "scopeResourceType" = @type AND "scopeResourceId" = @folderId`
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" IN (`+members+`)`, args); err != nil {
		return dbErr("Failed to delete PAM folder members", "pamfolder.DeleteMembers", err)
	}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE id IN (`+members+`)`, args); err != nil {
		return dbErr("Failed to delete PAM folder members", "pamfolder.DeleteMembers", err)
	}
	return nil
}

func (s *postgres) ListAdminRecipients(ctx context.Context, projectID string, folderID uuid.UUID, now time.Time) ([]Recipient, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `WITH admins AS (
			SELECT m."actorUserId", m."actorGroupId" FROM memberships m
			WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId AND m."scopeResourceType" = @type
			AND m."scopeResourceId" = @folderId AND m."isActive"
			AND EXISTS (SELECT 1 FROM membership_roles mr WHERE mr."membershipId" = m.id AND mr.role = 'admin'
				AND (NOT mr."isTemporary" OR mr."temporaryAccessEndTime" > @now)))
		SELECT u.id, COALESCE(u.email, ''), u.username FROM users u WHERE u.id IN (
			SELECT "actorUserId" FROM admins WHERE "actorUserId" IS NOT NULL
			UNION SELECT gm."userId" FROM user_group_membership gm
			WHERE gm."groupId" IN (SELECT "actorGroupId" FROM admins WHERE "actorGroupId" IS NOT NULL) AND NOT gm."isPending")
		ORDER BY u.id`,
		pgx.NamedArgs{"projectId": projectID, "type": folderResourceType, "folderId": folderID.String(), "now": now})
	if err != nil {
		return nil, dbErr("Failed to list PAM folder admins", "pamfolder.ListAdminRecipients", err)
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Recipient, error) {
		var r Recipient
		err := row.Scan(&r.UserID, &r.Email, &r.Username)
		return r, err
	})
}

func (s *postgres) FindUser(ctx context.Context, id uuid.UUID) (*Recipient, error) {
	var r Recipient
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT id, COALESCE(email, ''), username FROM users WHERE id = @id`,
		pgx.NamedArgs{"id": id}).Scan(&r.UserID, &r.Email, &r.Username)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("Failed to find user", "pamfolder.FindUser", err)
	}
	return &r, nil
}
