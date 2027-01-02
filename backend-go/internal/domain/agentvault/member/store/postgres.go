package store

import (
	"context"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

var actorColumn = map[models.Type]string{
	models.TypeUser: `"actorUserId"`, models.TypeMachineIdentity: `"actorIdentityId"`, models.TypeGroup: `"actorGroupId"`,
}

const actorJoins = `
	LEFT JOIN users u ON u.id = m."actorUserId"
	LEFT JOIN identities i ON i.id = m."actorIdentityId"
	LEFT JOIN groups g ON g.id = m."actorGroupId"`

const searchWhere = ` AND (@term::text IS NULL OR u.username ILIKE @term OR u.email ILIKE @term
	OR CONCAT_WS(' ', u."firstName", u."lastName") ILIKE @term OR i.name ILIKE @term OR g.name ILIKE @term)`

const actorOrder = ` ORDER BY COALESCE(u.username, i.name, g.name, '') ASC, m.id ASC LIMIT @limit OFFSET @offset`

const actorColumns = `m."actorUserId"::text, m."actorIdentityId"::text, m."actorGroupId"::text, u.username, u.email,
	u."firstName", u."lastName", i.name, i."projectId", i."orgId"::text, g.name`

func args(f ListFilter) pgx.NamedArgs {
	var term *string
	if f.Search != "" {
		like := "%" + sqlfilter.EscapeLike(f.Search) + "%"
		term = &like
	}
	a := pgx.NamedArgs{"projectId": f.ProjectID, "orgId": f.OrgID, "term": term, "limit": f.Limit, "offset": f.Offset}
	if f.ExcludeGrantOn != nil {
		a["grantType"], a["grantId"] = f.ExcludeGrantOn.ResourceType, f.ExcludeGrantOn.ResourceID
	}
	if f.ExcludeDelegationID != "" {
		a["delegationId"] = f.ExcludeDelegationID
	}
	return a
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to %s", op).WithErrf("member.%s: %w", op, err)
}

type actorRow struct {
	userID, identityID, groupID                  *string
	username, email, firstName, lastName         *string
	identityName, identityProjectID, identityOrg *string
	groupName                                    *string
	pending                                      bool
}

func (r *actorRow) targets() []any {
	return []any{&r.userID, &r.identityID, &r.groupID, &r.username, &r.email, &r.firstName, &r.lastName,
		&r.identityName, &r.identityProjectID, &r.identityOrg, &r.groupName}
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (r *actorRow) actor(projectID string) models.Actor {
	switch {
	case r.identityID != nil:
		return models.Actor{Type: models.TypeMachineIdentity, ID: *r.identityID, Name: deref(r.identityName),
			IsManagedByAgentVault: r.identityProjectID != nil && *r.identityProjectID == projectID, OrgID: r.identityOrg}
	case r.groupID != nil:
		return models.Actor{Type: models.TypeGroup, ID: *r.groupID, Name: deref(r.groupName)}
	}
	return models.Actor{Type: models.TypeUser, ID: deref(r.userID), Username: deref(r.username), Email: r.email,
		FirstName: r.firstName, LastName: r.lastName, IsOrgMembershipPending: r.pending}
}

func typeFilter(types []models.Type, extra func(models.Type) string) string {
	parts := make([]string, 0, len(types))
	for _, t := range types {
		parts = append(parts, "(m."+actorColumn[t]+" IS NOT NULL"+extra(t)+")")
	}
	return " AND (" + strings.Join(parts, " OR ") + ")"
}

func (s *postgres) count(ctx context.Context, from string, a pgx.NamedArgs, op string) (int, error) {
	var total int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(m.id) `+from, a).Scan(&total); err != nil {
		return 0, dbErr(op, err)
	}
	return total, nil
}

// notGranted sits inside a kind's block, where its column is known non-null: NULL NOT IN (...) would drop every row.
func notGranted(f ListFilter, t models.Type) string {
	if f.ExcludeGrantOn == nil {
		return ""
	}
	col := actorColumn[t]
	return ` AND m.` + col + ` NOT IN (SELECT ` + col + ` FROM memberships WHERE scope = 'resource' AND "scopeProjectId" = @projectId
		AND "scopeResourceType" = @grantType AND "scopeResourceId" = @grantId AND ` + col + ` IS NOT NULL)`
}

// notNamed needs no actor column: a delegation names a member by its membership row.
func notNamed(f ListFilter) string {
	if f.ExcludeDelegationID == "" {
		return ""
	}
	return ` AND NOT EXISTS (SELECT 1 FROM agent_vault_delegation_subjects ds WHERE ds."delegationId" = @delegationId AND ds."membershipId" = m.id)`
}

func (s *postgres) ListMembers(ctx context.Context, f ListFilter) ([]models.Member, int, error) {
	from := `FROM memberships m` + actorJoins + `
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId` +
		typeFilter(f.Types, func(t models.Type) string { return notGranted(f, t) }) + notNamed(f) + searchWhere
	a := args(f)
	total, err := s.count(ctx, from, a, "find agent vault product members")
	if err != nil {
		return nil, 0, err
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+actorColumns+`, m."createdAt", m."isActive",
		(SELECT mr.role FROM membership_roles mr WHERE mr."membershipId" = m.id ORDER BY mr."createdAt" ASC LIMIT 1),
		EXISTS (SELECT 1 FROM memberships om WHERE om.scope = 'organization' AND om."scopeOrgId" = @orgId
			AND om."actorUserId" = m."actorUserId" AND om.status = 'invited') `+from+actorOrder, a)
	if err != nil {
		return nil, 0, dbErr("find agent vault product members", err)
	}
	defer rows.Close()
	members := []models.Member{}
	for rows.Next() {
		var r actorRow
		var addedAt time.Time
		var active bool
		var role *string
		if err := rows.Scan(append(r.targets(), &addedAt, &active, &role, &r.pending)...); err != nil {
			return nil, 0, dbErr("find agent vault product members", err)
		}
		member := models.Member{Actor: r.actor(f.ProjectID), Role: models.DefaultRole, IsActive: active, AddedAt: addedAt}
		if role != nil {
			member.Role = *role
		}
		members = append(members, member)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, dbErr("find agent vault product members", err)
	}
	return members, total, nil
}

// orgActors is every org-scope membership, plus users and identities who reach the org only through an active
// group, as if they held a row of their own.
const orgActors = `(
	SELECT id, scope, "scopeOrgId", "isActive", status, "actorUserId", "actorIdentityId", "actorGroupId"
	FROM memberships WHERE scope = 'organization' AND "scopeOrgId" = @orgId
	UNION ALL
	SELECT DISTINCT ugm."userId", 'organization', @orgId::uuid, true, NULL::text, ugm."userId", NULL::uuid, NULL::uuid
	FROM user_group_membership ugm JOIN memberships go ON go."actorGroupId" = ugm."groupId"
	WHERE go.scope = 'organization' AND go."scopeOrgId" = @orgId AND go."isActive" = true
		AND NOT EXISTS (SELECT 1 FROM memberships d WHERE d.scope = 'organization' AND d."scopeOrgId" = @orgId AND d."actorUserId" = ugm."userId")
	UNION ALL
	SELECT DISTINCT igm."identityId", 'organization', @orgId::uuid, true, NULL::text, NULL::uuid, igm."identityId", NULL::uuid
	FROM identity_group_membership igm JOIN memberships go ON go."actorGroupId" = igm."groupId"
	WHERE go.scope = 'organization' AND go."scopeOrgId" = @orgId AND go."isActive" = true
		AND NOT EXISTS (SELECT 1 FROM memberships d WHERE d.scope = 'organization' AND d."scopeOrgId" = @orgId AND d."actorIdentityId" = igm."identityId")
) m`

func (s *postgres) ListAvailable(ctx context.Context, f ListFilter) ([]models.Actor, int, error) {
	notMember := func(t models.Type) string {
		col := actorColumn[t]
		extra := ` AND m.` + col + ` NOT IN (SELECT ` + col + ` FROM memberships WHERE scope = 'project' AND "scopeProjectId" = @projectId AND ` + col + ` IS NOT NULL)`
		switch t {
		case models.TypeUser:
			extra += ` AND u."isGhost" = false`
		case models.TypeMachineIdentity:
			extra += ` AND i."projectId" IS NULL`
		case models.TypeGroup:
		}
		return extra
	}
	from := `FROM ` + orgActors + actorJoins + `
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive" = true` +
		typeFilter(f.Types, notMember) + searchWhere
	a := args(f)
	total, err := s.count(ctx, from, a, "find available agent vault actors")
	if err != nil {
		return nil, 0, err
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+actorColumns+`, COALESCE(m.status = 'invited', false) `+from+actorOrder, a)
	if err != nil {
		return nil, 0, dbErr("find available agent vault actors", err)
	}
	defer rows.Close()
	actors := []models.Actor{}
	for rows.Next() {
		var r actorRow
		if err := rows.Scan(append(r.targets(), &r.pending)...); err != nil {
			return nil, 0, dbErr("find available agent vault actors", err)
		}
		actors = append(actors, r.actor(f.ProjectID))
	}
	if err := rows.Err(); err != nil {
		return nil, 0, dbErr("find available agent vault actors", err)
	}
	return actors, total, nil
}
