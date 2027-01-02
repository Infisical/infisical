package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `p.id, p.name, p.slug, p."orgId", p.type, p."createdAt", p."updatedAt", p.version, p."pitVersionLimit",
	p."enforceCapitalization", p."secretSharing", p."showSnapshotsLegacy", p."secretBlindIndexEnabled",
	p."isLegacyAdditionalPrivilegesEnabled", p."isAgentVaultOriginal", p."autoCapitalization", p."upgradeStatus",
	p."kmsCertificateKeyId", p."auditLogsRetentionDays", p."kmsSecretManagerKeyId", p."kmsSecretManagerEncryptedDataKey",
	p.description, p."hasDeleteProtection", p."defaultProduct", p."secretDetectionIgnoreValues",
	p."enforceEncryptedSecretManagerSecretMetadata", p."defaultMembershipRole", p."deleteAfter", p."softDeletedAt",
	p."deletedByActorType", p."deletedByActorId"`

// returning is columns for a write, whose target table takes no alias.
var returning = strings.ReplaceAll(columns, "p.", "")

// scanTargets lists rec's fields in the order of columns.
func scanTargets(rec *models.Record) []any {
	return []any{
		&rec.ID, &rec.Name, &rec.Slug, &rec.OrgID, &rec.Type, &rec.CreatedAt, &rec.UpdatedAt, &rec.Version, &rec.PitVersionLimit,
		&rec.EnforceCapitalization, &rec.SecretSharing, &rec.ShowSnapshotsLegacy, &rec.SecretBlindIndexEnabled,
		&rec.IsLegacyAdditionalPrivilegesEnabled, &rec.IsAgentVaultOriginal, &rec.AutoCapitalization, &rec.UpgradeStatus,
		&rec.KmsCertificateKeyID, &rec.AuditLogsRetentionDays, &rec.KmsSecretManagerKeyID, &rec.KmsSecretManagerEncryptedDataKey,
		&rec.Description, &rec.HasDeleteProtection, &rec.DefaultProduct, &rec.SecretDetectionIgnoreValues,
		&rec.EnforceEncryptedSecretManagerSecretMetadata, &rec.DefaultMembershipRole, &rec.DeleteAfter, &rec.SoftDeletedAt,
		&rec.DeletedByActorType, &rec.DeletedByActorID,
	}
}

func scanProject(row pgx.CollectableRow) (*models.Project, error) {
	var rec models.Record
	if err := row.Scan(scanTargets(&rec)...); err != nil {
		return nil, err
	}
	return models.Restore(rec), nil
}

func one(rows pgx.Rows, err error, op string) (*models.Project, error) {
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project").WithErrf("%s: %w", op, err)
	}
	project, err := pgx.CollectExactlyOneRow(rows, scanProject)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project").WithErrf("%s: %w", op, err)
	}
	return project, nil
}

func (s *postgres) FindByID(ctx context.Context, projectID string) (*models.Project, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM projects p WHERE p.id = @id AND p."deleteAfter" IS NULL`, pgx.NamedArgs{"id": projectID})
	return one(rows, err, "projects.FindByID")
}

func (s *postgres) FindBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*models.Project, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM projects p WHERE p."orgId" = @orgId AND p.slug = @slug AND p."deleteAfter" IS NULL LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "slug": slug})
	return one(rows, err, "projects.FindBySlug")
}

func (s *postgres) FindIncludingDeleted(ctx context.Context, projectID string) (*models.Project, error) {
	// Deletion and restoration must see the latest lifecycle state.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx,
		`SELECT `+columns+` FROM projects p WHERE p.id = @id`, pgx.NamedArgs{"id": projectID})
	return one(rows, err, "projects.FindIncludingDeleted")
}

// FindSlugHolder reads the primary: it guards the insert of a project with that slug.
func (s *postgres) FindSlugHolder(ctx context.Context, orgID uuid.UUID, slug string) (bool, *time.Time, error) {
	var deleteAfter *time.Time
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT "deleteAfter" FROM projects WHERE "orgId" = @orgId AND slug = @slug LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "slug": slug}).Scan(&deleteAfter)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, nil
	}
	if err != nil {
		return false, nil, errutil.DatabaseErr("Failed to load project").WithErrf("projects.FindSlugHolder: %w", err)
	}
	return true, deleteAfter, nil
}

func (s *postgres) ListByIDs(ctx context.Context, projectIDs []string, orgIDs []uuid.UUID) ([]*models.Project, error) {
	if len(projectIDs) == 0 || len(orgIDs) == 0 {
		return []*models.Project{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+columns+` FROM projects p
		WHERE p.id = ANY(@ids::text[]) AND p."orgId" = ANY(@orgIds::uuid[]) AND p."deleteAfter" IS NULL
		ORDER BY lower(p.name) ASC, p.id ASC`, pgx.NamedArgs{"ids": projectIDs, "orgIds": orgIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list projects").WithErrf("projects.ListByIDs: %w", err)
	}
	projects, err := pgx.CollectRows(rows, scanProject)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list projects").WithErrf("projects.ListByIDs: %w", err)
	}
	return projects, nil
}

// Search reads access control's memberships and group member tables to flag each project, so a
// search never loads an org's memberships.
func (s *postgres) Search(ctx context.Context, search models.Search) ([]models.SearchHit, int, error) {
	actorColumn, groupTable, groupActorColumn := `"actorIdentityId"`, "identity_group_membership", `"identityId"`
	if search.Member.IsUser {
		actorColumn, groupTable, groupActorColumn = `"actorUserId"`, "user_group_membership", `"userId"`
	}
	sortColumn := `p.name`
	if search.SortBy == models.SearchSortCreatedAt {
		sortColumn = `p."createdAt"`
	}
	direction := "ASC"
	if search.Descending {
		direction = "DESC"
	}
	order := sortColumn + " " + direction + " NULLS LAST"
	if search.SortBy != models.SearchSortName {
		order += ", p.name ASC"
	}
	projectMemberships := `SELECT m."scopeProjectId" FROM memberships m WHERE m.scope = 'project' AND m."scopeProjectId" IS NOT NULL AND `

	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+columns+`, COUNT(*) OVER() AS count,
			p.id IN (`+projectMemberships+`(m.`+actorColumn+` = @memberId OR m."actorGroupId" IN (
				SELECT g."groupId" FROM `+groupTable+` g WHERE g.`+groupActorColumn+` = @memberId))) AS "isMember",
			p.id IN (`+projectMemberships+`m.`+actorColumn+` = @memberId) AS "isDirectMember"
		FROM projects p
		WHERE p."orgId" = @orgId AND p."deleteAfter" IS NULL
			AND (@type = '' OR p.type = @type)
			AND (@name = '' OR p.name ILIKE @namePattern)
			AND (cardinality(@ids::text[]) = 0 OR p.id = ANY(@ids::text[]))
		ORDER BY `+order+`, p.id ASC
		LIMIT @limit OFFSET @offset`,
		pgx.NamedArgs{
			"memberId": search.Member.ID, "orgId": search.OrgID, "type": string(search.Type), "name": search.Name,
			"namePattern": "%" + escapeLike(search.Name) + "%", "ids": nonNil(search.ProjectIDs),
			"limit": search.Limit, "offset": search.Offset,
		})
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to search projects").WithErrf("projects.Search: %w", err)
	}
	total := 0
	hits, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.SearchHit, error) {
		var rec models.Record
		var hit models.SearchHit
		if err := row.Scan(append(scanTargets(&rec), &total, &hit.IsMember, &hit.IsDirectMember)...); err != nil {
			return hit, err
		}
		hit.Project = models.Restore(rec)
		return hit, nil
	})
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to search projects").WithErrf("projects.Search: %w", err)
	}
	return hits, total, nil
}

func nonNil(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}

// escapeLike ports sanitizeSqlLikeString: the LIKE wildcards in user input match themselves.
func escapeLike(value string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(value)
}

func (s *postgres) ListDeleted(ctx context.Context, orgID uuid.UUID, projectType models.Type, now time.Time) ([]models.DeletedProject, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT p.id, p.name, p.type, p."deleteAfter", p."softDeletedAt",
			u.id, u.email, u.username, u."firstName", u."lastName", i.id, i.name
		FROM projects p
		LEFT JOIN users u ON p."deletedByActorId" = u.id
		LEFT JOIN identities i ON p."deletedByActorId" = i.id
		WHERE p."orgId" = @orgId AND p."deleteAfter" > @now AND p."softDeletedAt" IS NOT NULL
			AND (@type = '' OR p.type = @type)
		ORDER BY p."deleteAfter" ASC`, pgx.NamedArgs{"orgId": orgID, "now": now, "type": string(projectType)})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list deleted projects").WithErrf("projects.ListDeleted: %w", err)
	}
	deleted, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.DeletedProject, error) {
		var d models.DeletedProject
		var userID, identityID *uuid.UUID
		var user models.DeletedByView
		var identityName *string
		if err := row.Scan(&d.ID, &d.Name, &d.Type, &d.DeleteAfter, &d.SoftDeletedAt,
			&userID, &user.Email, &user.Username, &user.FirstName, &user.LastName, &identityID, &identityName); err != nil {
			return d, err
		}
		switch {
		case userID != nil:
			user.Type, user.ID = models.DeletedByUser, *userID
			d.DeletedBy = &user
		case identityID != nil:
			by := models.DeletedByView{Type: models.DeletedByIdentity, ID: *identityID}
			if identityName != nil {
				by.Name = *identityName
			}
			d.DeletedBy = &by
		}
		return d, nil
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list deleted projects").WithErrf("projects.ListDeleted: %w", err)
	}
	return deleted, nil
}

// CountWorkspaces reads the primary: it backs a limit check that must see writes just made.
// The removed products "ssh" and "ai" keep their rows but use no workspace quota.
func (s *postgres) CountWorkspaces(ctx context.Context, orgID uuid.UUID) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT count(*) FROM projects
		WHERE "deleteAfter" IS NULL
			AND type NOT IN ('cert-manager', 'secret-scanning', 'pam', 'agent-vault', 'infra-management', 'ssh', 'ai')
			AND "orgId" IN (SELECT id FROM organizations WHERE id = @orgId OR "rootOrgId" = @orgId)`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count projects").WithErrf("projects.CountWorkspaces: %w", err)
	}
	return count, nil
}

func (s *postgres) LockWorkspaceCount(ctx context.Context, orgID uuid.UUID) error {
	if err := s.conn.Lock(ctx, "org-workspace-count:"+orgID.String()); err != nil {
		return errutil.DatabaseErr("Failed to count projects").WithErrf("projects.LockWorkspaceCount: %w", err)
	}
	return nil
}

func (s *postgres) Insert(ctx context.Context, project *models.Project) (*models.Project, error) {
	rec := project.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO projects (id, name, description, "orgId", slug, type, "kmsSecretManagerKeyId", version,
			"pitVersionLimit", "hasDeleteProtection", "createdAt", "updatedAt")
		VALUES (@id, @name, @description, @orgId, @slug, @type, @kmsKeyId, @version, @pitVersionLimit,
			@hasDeleteProtection, @createdAt, @updatedAt)
		RETURNING `+returning, pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "description": rec.Description, "orgId": rec.OrgID, "slug": rec.Slug,
		"type": string(rec.Type), "kmsKeyId": rec.KmsSecretManagerKeyID, "version": rec.Version,
		"pitVersionLimit": rec.PitVersionLimit, "hasDeleteProtection": rec.HasDeleteProtection,
		"createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
	})
	if err != nil {
		return nil, insertErr(err, rec.Slug)
	}
	inserted, err := pgx.CollectExactlyOneRow(rows, scanProject)
	if err != nil {
		return nil, insertErr(err, rec.Slug)
	}
	return inserted, nil
}

func insertErr(err error, slug string) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return errutil.BadRequest(`A project with the slug "%s" already exists in your organization. Please choose a different name or slug.`, slug)
		case "22001":
			return errutil.BadRequest("One or more fields exceed the allowed length. Please shorten and try again.")
		}
	}
	return errutil.DatabaseErr("Failed to create project").WithErrf("projects.Insert: %w", err)
}

func (s *postgres) SoftDelete(ctx context.Context, project *models.Project) (*models.Project, error) {
	rec := project.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE projects SET "deleteAfter" = @deleteAfter, "softDeletedAt" = @softDeletedAt,
			"deletedByActorType" = @actorType, "deletedByActorId" = @actorId, slug = @slug
		WHERE id = @id AND "deleteAfter" IS NULL
		RETURNING `+returning, pgx.NamedArgs{
		"id": rec.ID, "deleteAfter": rec.DeleteAfter, "softDeletedAt": rec.SoftDeletedAt,
		"actorType": rec.DeletedByActorType, "actorId": rec.DeletedByActorID, "slug": rec.Slug,
	})
	return one(rows, err, "projects.SoftDelete")
}

func (s *postgres) Expire(ctx context.Context, project *models.Project) (*models.Project, error) {
	rec := project.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE projects SET "deleteAfter" = @deleteAfter, slug = @slug
		WHERE id = @id AND "deleteAfter" IS NOT NULL
		RETURNING `+returning, pgx.NamedArgs{"id": rec.ID, "deleteAfter": rec.DeleteAfter, "slug": rec.Slug})
	return one(rows, err, "projects.Expire")
}

func (s *postgres) Restore(ctx context.Context, projectID string, now time.Time) (*models.Project, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE projects SET "deleteAfter" = NULL, "softDeletedAt" = NULL, "deletedByActorType" = NULL, "deletedByActorId" = NULL
		WHERE id = @id AND "deleteAfter" IS NOT NULL AND "deleteAfter" > @now
		RETURNING `+returning, pgx.NamedArgs{"id": projectID, "now": now})
	return one(rows, err, "projects.Restore")
}

func (s *postgres) Delete(ctx context.Context, projectID string) (*models.Project, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM projects WHERE id = @id RETURNING `+returning, pgx.NamedArgs{"id": projectID})
	return one(rows, err, "projects.Delete")
}

func (s *postgres) FindLabels(ctx context.Context, projectIDs []string, includeDeleted bool) ([]models.Label, error) {
	if len(projectIDs) == 0 {
		return []models.Label{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT p.id, p.name, p.type, p."orgId" FROM projects p
		WHERE p.id = ANY(@ids::text[]) AND (@includeDeleted OR p."deleteAfter" IS NULL)`,
		pgx.NamedArgs{"ids": projectIDs, "includeDeleted": includeDeleted})
	if err != nil {
		return nil, errutil.DatabaseErr("Find project labels").WithErrf("projects.FindLabels: %w", err)
	}
	labels, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Label, error) {
		var label models.Label
		err := row.Scan(&label.ID, &label.Name, &label.Type, &label.OrgID)
		return label, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find project labels").WithErrf("projects.FindLabels: %w", err)
	}
	return labels, nil
}

func (s *postgres) FindNewestID(ctx context.Context, orgID uuid.UUID, projectType models.Type, liveOnly bool) (string, error) {
	var id string
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT p.id FROM projects p
		WHERE p."orgId" = @orgId AND p.type = @type AND (NOT @liveOnly OR p."deleteAfter" IS NULL)
		ORDER BY p."createdAt" DESC LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "type": string(projectType), "liveOnly": liveOnly}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Find newest project of type").WithErrf("projects.FindNewestID: %w", err)
	}
	return id, nil
}

func (s *postgres) ListInOrg(ctx context.Context, orgID uuid.UUID, page models.OrgPage) ([]*models.Project, int, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT count(*) OVER() AS total, `+columns+` FROM projects p
		WHERE p."orgId" = @orgId AND p."deleteAfter" IS NULL AND (@search = '' OR p.name ILIKE @pattern)
		ORDER BY p.name ASC LIMIT NULLIF(@limit, 0) OFFSET @offset`,
		pgx.NamedArgs{
			"orgId": orgID, "search": page.Search, "pattern": "%" + escapeLike(page.Search) + "%",
			"limit": page.Limit, "offset": page.Offset,
		})
	if err != nil {
		return nil, 0, errutil.DatabaseErr("List org projects").WithErrf("projects.ListInOrg: %w", err)
	}
	total := 0
	projects, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*models.Project, error) {
		var rec models.Record
		if err := row.Scan(append([]any{&total}, scanTargets(&rec)...)...); err != nil {
			return nil, err
		}
		return models.Restore(rec), nil
	})
	if err != nil {
		return nil, 0, errutil.DatabaseErr("List org projects").WithErrf("projects.ListInOrg: %w", err)
	}
	return projects, total, nil
}
