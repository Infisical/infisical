package store

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to read organization members").WithErrf("orgmembers.%s: %w", op, err)
}

const memberColumns = `m.id, m."scopeOrgId", mr.role, mr."customRoleId", m.status, m."inviteEmail", m."isActive",
	m."lastLoginAuthMethod", m."lastLoginTime", u.id, u.username, u.email, u."firstName", u."lastName",
	u."isEmailVerified", k."publicKey"`

const memberJoins = `FROM memberships m
	JOIN users u ON u.id = m."actorUserId"
	JOIN membership_roles mr ON mr."membershipId" = m.id
	LEFT JOIN user_encryption_keys k ON k."userId" = u.id`

func memberDest(m *models.Member) []any {
	return []any{&m.ID, &m.OrgID, &m.Role, &m.RoleID, &m.Status, &m.InviteEmail, &m.IsActive,
		&m.LastLoginAuthMethod, &m.LastLoginTime, &m.User.ID, &m.User.Username, &m.User.Email, &m.User.FirstName,
		&m.User.LastName, &m.User.IsEmailVerified, &m.User.PublicKey}
}

func (s *postgres) ListMembers(ctx context.Context, orgID uuid.UUID) ([]models.Member, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+memberColumns+` `+memberJoins+`
		WHERE m."scopeOrgId" = @orgId AND m.scope = 'organization' AND m."actorUserId" IS NOT NULL AND u."isGhost" = false
		ORDER BY u."firstName", u."lastName"`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, dbErr("ListMembers", err)
	}
	defer rows.Close()
	members := []models.Member{}
	for rows.Next() {
		var m models.Member
		if err := rows.Scan(memberDest(&m)...); err != nil {
			return nil, dbErr("ListMembers", err)
		}
		members = append(members, m)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("ListMembers", err)
	}
	return members, nil
}

func (s *postgres) FindMember(ctx context.Context, membershipID uuid.UUID) (*models.MemberDetail, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+memberColumns+`, r.slug, md.id, md.key, md.value `+memberJoins+`
		LEFT JOIN roles r ON r.id = mr."customRoleId"
		LEFT JOIN identity_metadata md ON md."userId" = m."actorUserId" AND md."orgId" = m."scopeOrgId"
		WHERE m.id = @id AND m.scope = 'organization' AND m."actorUserId" IS NOT NULL AND u."isGhost" = false`,
		pgx.NamedArgs{"id": membershipID})
	if err != nil {
		return nil, dbErr("FindMember", err)
	}
	defer rows.Close()
	var detail *models.MemberDetail
	seen := map[uuid.UUID]bool{}
	for rows.Next() {
		var (
			m                  models.MemberDetail
			metaID             *uuid.UUID
			metaKey, metaValue *string
		)
		if err := rows.Scan(append(memberDest(&m.Member), &m.CustomRoleSlug, &metaID, &metaKey, &metaValue)...); err != nil {
			return nil, dbErr("FindMember", err)
		}
		if detail == nil {
			m.Metadata = []models.MetadataEntry{}
			detail = &m
		}
		if metaID != nil && !seen[*metaID] {
			seen[*metaID] = true
			detail.Metadata = append(detail.Metadata, models.MetadataEntry{ID: *metaID, Key: deref(metaKey), Value: deref(metaValue)})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("FindMember", err)
	}
	return detail, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (s *postgres) ListActorProjects(ctx context.Context, kind ActorKind, actorID, orgID uuid.UUID) ([]models.Project, error) {
	actorColumn, groupTable, groupColumn := `"actorUserId"`, "user_group_membership", `"userId"`
	if kind == ActorIdentity {
		actorColumn, groupTable, groupColumn = `"actorIdentityId"`, "identity_group_membership", `"identityId"`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT p.id, p.name, p.slug, p."orgId", e.slug, e.name
		FROM projects p
		LEFT JOIN project_environments e ON e."projectId" = p.id AND e."deleteAfter" IS NULL
		WHERE p."orgId" = @orgId AND p."deleteAfter" IS NULL
		AND p.id IN (
			SELECT "scopeProjectId" FROM memberships WHERE scope = 'project' AND `+actorColumn+` = @actorId
			UNION
			SELECT "scopeProjectId" FROM memberships WHERE scope = 'project' AND "actorGroupId" IN (
				SELECT g.id FROM groups g JOIN `+groupTable+` gm ON gm."groupId" = g.id WHERE gm.`+groupColumn+` = @actorId))
		ORDER BY lower(p.name) ASC, p.id ASC, e.position ASC`, pgx.NamedArgs{"orgId": orgID, "actorId": actorID})
	if err != nil {
		return nil, dbErr("ListActorProjects", err)
	}
	defer rows.Close()
	projects := []models.Project{}
	for rows.Next() {
		var (
			p                models.Project
			envSlug, envName *string
		)
		if err := rows.Scan(&p.ID, &p.Name, &p.Slug, &p.OrgID, &envSlug, &envName); err != nil {
			return nil, dbErr("ListActorProjects", err)
		}
		if len(projects) == 0 || projects[len(projects)-1].ID != p.ID {
			p.Environments = []models.Environment{}
			projects = append(projects, p)
		}
		if envSlug != nil {
			last := &projects[len(projects)-1]
			last.Environments = append(last.Environments, models.Environment{Slug: *envSlug, Name: deref(envName)})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("ListActorProjects", err)
	}
	return projects, nil
}

// EscapeLike escapes LIKE wildcards the way the TS sanitizeSqlLikeString does.
func EscapeLike(value string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(value)
}

const projectMembershipFilter = `FROM memberships m
	JOIN projects p ON p.id = m."scopeProjectId"
	JOIN users u ON u.id = m."actorUserId"
	WHERE m.scope = 'project' AND m."actorUserId" IS NOT NULL AND u.id = @userId AND u."isGhost" = false
	AND p."orgId" = @orgId AND p."deleteAfter" IS NULL
	AND (@search = '' OR p.name ILIKE '%' || @search || '%')
	AND (@excludeType = '' OR p.type <> @excludeType)`

func (s *postgres) ListProjectMemberships(ctx context.Context, q models.ProjectMembershipQuery) (models.ProjectMembershipPage, error) {
	order := "ASC"
	if q.Descending {
		order = "DESC"
	}
	args := pgx.NamedArgs{"userId": q.UserID, "orgId": q.OrgID, "search": EscapeLike(q.Search), "excludeType": q.ExcludeProjectType}
	reader := s.conn.Reader(pgtx.Replica)
	page := models.ProjectMembershipPage{Memberships: []models.ProjectMembership{}}
	pageFilter := ""
	if q.Paged() {
		const countable = ` AND EXISTS (SELECT 1 FROM membership_roles mr WHERE mr."membershipId" = m.id)`
		args["offset"], args["limit"] = q.Offset, q.Limit
		rows, err := reader.Query(ctx, `SELECT m.id, count(*) OVER () `+projectMembershipFilter+countable+`
			ORDER BY lower(p.name) `+order+`, m.id ASC OFFSET @offset LIMIT @limit`, args)
		if err != nil {
			return page, dbErr("ListProjectMemberships", err)
		}
		ids := []uuid.UUID{}
		for rows.Next() {
			var id uuid.UUID
			if err := rows.Scan(&id, &page.TotalCount); err != nil {
				rows.Close()
				return page, dbErr("ListProjectMemberships", err)
			}
			ids = append(ids, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return page, dbErr("ListProjectMemberships", err)
		}
		if len(ids) == 0 {
			if q.Offset > 0 {
				if err := reader.QueryRow(ctx, `SELECT count(*) `+projectMembershipFilter+countable, args).Scan(&page.TotalCount); err != nil {
					return page, dbErr("ListProjectMemberships", err)
				}
			}
			return page, nil
		}
		args["ids"] = ids
		pageFilter = ` AND m.id = ANY(@ids)`
	}
	rows, err := reader.Query(ctx, `SELECT m.id, p.id, p.name, p.type, u.id, u.username, u.email, u."firstName", u."lastName",
		mr.id, mr.role, mr."customRoleId", r.name, r.slug, mr."isTemporary", mr."temporaryMode", mr."temporaryRange",
		mr."temporaryAccessStartTime", mr."temporaryAccessEndTime"
		`+strings.Replace(projectMembershipFilter, "WHERE", `JOIN membership_roles mr ON mr."membershipId" = m.id
		LEFT JOIN roles r ON r.id = mr."customRoleId"
		WHERE`, 1)+pageFilter+`
		ORDER BY lower(p.name) `+order+`, m.id ASC`, args)
	if err != nil {
		return page, dbErr("ListProjectMemberships", err)
	}
	defer rows.Close()
	index := map[uuid.UUID]int{}
	for rows.Next() {
		var (
			pm   models.ProjectMembership
			role models.ProjectRole
		)
		if err := rows.Scan(&pm.ID, &pm.ProjectID, &pm.ProjectName, &pm.ProjectType, &pm.User.ID, &pm.User.Username,
			&pm.User.Email, &pm.User.FirstName, &pm.User.LastName, &role.ID, &role.Role, &role.CustomRoleID,
			&role.CustomRoleName, &role.CustomRoleSlug, &role.IsTemporary, &role.TemporaryMode, &role.TemporaryRange,
			&role.TemporaryAccessStartTime, &role.TemporaryAccessEndTime); err != nil {
			return page, dbErr("ListProjectMemberships", err)
		}
		i, ok := index[pm.ID]
		if !ok {
			i = len(page.Memberships)
			index[pm.ID] = i
			page.Memberships = append(page.Memberships, pm)
		}
		page.Memberships[i].Roles = append(page.Memberships[i].Roles, role)
	}
	if err := rows.Err(); err != nil {
		return page, dbErr("ListProjectMemberships", err)
	}
	if !q.Paged() {
		page.TotalCount = len(page.Memberships)
	}
	return page, nil
}
