package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/grant/models"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

var actorColumn = map[member.Type]string{
	member.TypeUser: `"actorUserId"`, member.TypeMachineIdentity: `"actorIdentityId"`, member.TypeGroup: `"actorGroupId"`,
}

func table(kind models.Kind) string {
	if kind == models.KindService {
		return "agent_vault_services"
	}
	return "agent_vault_skills"
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to %s", op).WithErrf("grant.%s: %w", op, err)
}

func (s *postgres) FindTarget(ctx context.Context, kind models.Kind, projectID, id string) (*models.Target, error) {
	var t models.Target
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT id::text, name FROM `+table(kind)+`
		WHERE id = @id AND "projectId" = @projectId AND "sessionId" IS NULL`,
		pgx.NamedArgs{"id": id, "projectId": projectID}).Scan(&t.ID, &t.Name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("find agent vault "+kind.Noun(), err)
	}
	return &t, nil
}

func (s *postgres) LockTarget(ctx context.Context, kind models.Kind, projectID, id string) (bool, error) {
	var found string
	err := s.conn.Writer().QueryRow(ctx, `SELECT id::text FROM `+table(kind)+`
		WHERE id = @id AND "projectId" = @projectId AND "sessionId" IS NULL FOR UPDATE`,
		pgx.NamedArgs{"id": id, "projectId": projectID}).Scan(&found)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, dbErr("lock agent vault "+kind.Noun(), err)
	}
	return true, nil
}

const grantWhere = `m.scope = 'resource' AND m."scopeProjectId" = @projectId AND m."scopeResourceType" = @resourceType
	AND m."scopeResourceId" = @resourceId`

func (s *postgres) ListGrantees(ctx context.Context, f ListFilter) ([]models.Grantee, int, error) {
	var term *string
	if f.Search != "" {
		like := "%" + sqlfilter.EscapeLike(f.Search) + "%"
		term = &like
	}
	a := pgx.NamedArgs{"projectId": f.ProjectID, "orgId": f.OrgID, "resourceType": f.Kind.ResourceType(),
		"resourceId": f.ResourceID, "term": term, "limit": f.Limit, "offset": f.Offset}
	from := ` FROM memberships m
		LEFT JOIN users u ON u.id = m."actorUserId"
		LEFT JOIN identities i ON i.id = m."actorIdentityId"
		LEFT JOIN groups g ON g.id = m."actorGroupId"
		WHERE ` + grantWhere + ` AND m."isActive" = true
		AND (@term::text IS NULL OR u.username ILIKE @term OR u.email ILIKE @term
			OR CONCAT_WS(' ', u."firstName", u."lastName") ILIKE @term OR i.name ILIKE @term OR g.name ILIKE @term)`
	if f.Type != nil {
		from += ` AND m.` + actorColumn[*f.Type] + ` IS NOT NULL`
	}
	r := s.conn.Reader(pgtx.Replica)
	var total int
	if err := r.QueryRow(ctx, `SELECT count(m.id)`+from, a).Scan(&total); err != nil {
		return nil, 0, dbErr("find agent vault grant members", err)
	}
	// The id breaks ties: a bulk grant leaves many rows sharing one createdAt.
	rows, err := r.Query(ctx, `SELECT m."actorUserId"::text, m."actorIdentityId"::text, m."actorGroupId"::text, m."createdAt",
		u.username, u.email, u."firstName", u."lastName", i.name, g.name,
		EXISTS (SELECT 1 FROM memberships om WHERE om.scope = 'organization' AND om."scopeOrgId" = @orgId
			AND om."actorUserId" = m."actorUserId" AND om.status = 'invited')`+from+`
		ORDER BY m."createdAt" ASC, m.id ASC LIMIT @limit OFFSET @offset`, a)
	if err != nil {
		return nil, 0, dbErr("find agent vault grant members", err)
	}
	defer rows.Close()
	out := []models.Grantee{}
	for rows.Next() {
		var userID, identityID, groupID, username, email, firstName, lastName, identityName, groupName *string
		var g models.Grantee
		if err := rows.Scan(&userID, &identityID, &groupID, &g.GrantedAt, &username, &email, &firstName, &lastName,
			&identityName, &groupName, &g.IsOrgMembershipPending); err != nil {
			return nil, 0, dbErr("find agent vault grant members", err)
		}
		switch {
		case identityID != nil:
			g.Actor = member.Actor{Type: member.TypeMachineIdentity, ID: *identityID, Name: deref(identityName)}
		case groupID != nil:
			g.Actor = member.Actor{Type: member.TypeGroup, ID: *groupID, Name: deref(groupName)}
		default:
			g.Actor = member.Actor{Type: member.TypeUser, ID: deref(userID), Username: deref(username), Email: email,
				FirstName: firstName, LastName: lastName, IsOrgMembershipPending: g.IsOrgMembershipPending}
		}
		out = append(out, g)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, dbErr("find agent vault grant members", err)
	}
	return out, total, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// refOf reads the one non-null actor column of a membership row.
func refOf(userID, identityID, groupID *string) member.Ref {
	switch {
	case identityID != nil:
		return member.Ref{Type: member.TypeMachineIdentity, ID: *identityID}
	case groupID != nil:
		return member.Ref{Type: member.TypeGroup, ID: *groupID}
	}
	return member.Ref{Type: member.TypeUser, ID: deref(userID)}
}

func actorArgs(a pgx.NamedArgs, actors []member.Ref) pgx.NamedArgs {
	a["users"] = member.IDsOf(actors, member.TypeUser)
	a["identities"] = member.IDsOf(actors, member.TypeMachineIdentity)
	a["groups"] = member.IDsOf(actors, member.TypeGroup)
	return a
}

const heldByActors = `(m."actorUserId" = ANY(@users::uuid[]) OR m."actorIdentityId" = ANY(@identities::uuid[])
	OR m."actorGroupId" = ANY(@groups::uuid[]))`

func (s *postgres) keys(ctx context.Context, q pg.Querier, op, query string, a pgx.NamedArgs) (map[string]bool, error) {
	rows, err := q.Query(ctx, query, a)
	if err != nil {
		return nil, dbErr(op, err)
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var userID, identityID, groupID *string
		if err := rows.Scan(&userID, &identityID, &groupID); err != nil {
			return nil, dbErr(op, err)
		}
		out[refOf(userID, identityID, groupID).Key()] = true
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}
	return out, nil
}

// ProjectMembers reads the primary: it guards a grant written next.
func (s *postgres) ProjectMembers(ctx context.Context, projectID string, actors []member.Ref) (map[string]bool, error) {
	return s.keys(ctx, s.conn.Reader(pgtx.Primary), "find agent vault project members", `SELECT m."actorUserId"::text,
		m."actorIdentityId"::text, m."actorGroupId"::text FROM memberships m
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND `+heldByActors,
		actorArgs(pgx.NamedArgs{"projectId": projectID}, actors))
}

func (s *postgres) InProjectThroughGroup(ctx context.Context, projectID string, actor member.Ref) (bool, error) {
	var found bool
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships m
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND m."actorGroupId" IN (
			SELECT "groupId" FROM user_group_membership WHERE "userId" = ANY(@users::uuid[])
			UNION ALL SELECT "groupId" FROM identity_group_membership WHERE "identityId" = ANY(@identities::uuid[])))`,
		actorArgs(pgx.NamedArgs{"projectId": projectID}, []member.Ref{actor})).Scan(&found)
	if err != nil {
		return false, dbErr("find agent vault group membership", err)
	}
	return found, nil
}

// LockProjectMemberships takes the actors' rows FOR KEY SHARE, then their memberships FOR SHARE, in id order.
func (s *postgres) LockProjectMemberships(ctx context.Context, projectID string, actors []member.Ref) (map[string]bool, error) {
	if len(actors) == 0 {
		return map[string]bool{}, nil
	}
	w := s.conn.Writer()
	a := actorArgs(pgx.NamedArgs{"projectId": projectID}, actors)
	for _, lock := range []string{
		`SELECT id FROM users WHERE id = ANY(@users::uuid[]) ORDER BY id FOR KEY SHARE`,
		`SELECT id FROM identities WHERE id = ANY(@identities::uuid[]) ORDER BY id FOR KEY SHARE`,
		`SELECT id FROM groups WHERE id = ANY(@groups::uuid[]) ORDER BY id FOR KEY SHARE`,
	} {
		if _, err := w.Exec(ctx, lock, a); err != nil {
			return nil, dbErr("lock agent vault project members", err)
		}
	}
	return s.keys(ctx, w, "lock agent vault project members", `SELECT m."actorUserId"::text, m."actorIdentityId"::text,
		m."actorGroupId"::text FROM memberships m
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND `+heldByActors+` ORDER BY m.id FOR SHARE`, a)
}

func grantArgs(kind models.Kind, projectID, resourceID string) pgx.NamedArgs {
	return pgx.NamedArgs{"projectId": projectID, "resourceType": kind.ResourceType(), "resourceId": resourceID}
}

// FindGrants runs in the grant change's transaction, behind the resource lock.
func (s *postgres) FindGrants(ctx context.Context, kind models.Kind, projectID, resourceID string, actors []member.Ref) ([]models.Grant, error) {
	a := grantArgs(kind, projectID, resourceID)
	where := grantWhere
	if actors != nil {
		a = actorArgs(a, actors)
		where += ` AND ` + heldByActors
	}
	rows, err := s.conn.Writer().Query(ctx, `SELECT m.id::text, m."actorUserId"::text, m."actorIdentityId"::text,
		m."actorGroupId"::text, m."createdAt" FROM memberships m WHERE `+where, a)
	if err != nil {
		return nil, dbErr("find agent vault grants", err)
	}
	defer rows.Close()
	out := []models.Grant{}
	for rows.Next() {
		var g models.Grant
		var userID, identityID, groupID *string
		if err := rows.Scan(&g.MembershipID, &userID, &identityID, &groupID, &g.CreatedAt); err != nil {
			return nil, dbErr("find agent vault grants", err)
		}
		g.Actor = refOf(userID, identityID, groupID)
		out = append(out, g)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("find agent vault grants", err)
	}
	return out, nil
}

func (s *postgres) CreateGrants(ctx context.Context, orgID, projectID string, kind models.Kind, resourceID string, actors []member.Ref) ([]models.Grant, error) {
	w := s.conn.Writer()
	out := make([]models.Grant, 0, len(actors))
	for _, actor := range actors {
		g := models.Grant{Actor: actor}
		a := grantArgs(kind, projectID, resourceID)
		a["orgId"], a["actorId"] = orgID, actor.ID
		err := w.QueryRow(ctx, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType",
			"scopeResourceId", `+actorColumn[actor.Type]+`, "isActive")
			VALUES ('resource', @orgId, @projectId, @resourceType, @resourceId, @actorId, true) RETURNING id::text, "createdAt"`,
			a).Scan(&g.MembershipID, &g.CreatedAt)
		if isUniqueViolation(err) {
			return nil, ErrAlreadyGranted
		}
		if err != nil {
			return nil, dbErr("create agent vault grants", err)
		}
		if _, err := w.Exec(ctx, `INSERT INTO membership_roles ("membershipId", role) VALUES (@id, @role)`,
			pgx.NamedArgs{"id": g.MembershipID, "role": models.ConsumerRole}); err != nil {
			return nil, dbErr("create agent vault grants", err)
		}
		out = append(out, g)
	}
	return out, nil
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func (s *postgres) DeleteGrants(ctx context.Context, membershipIDs []string) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE id = ANY(@ids::uuid[])`,
		pgx.NamedArgs{"ids": membershipIDs}); err != nil {
		return dbErr("delete agent vault grants", err)
	}
	return nil
}

var bundleLinks = map[models.Kind]string{
	models.KindService: `SELECT b.id::text, b.name FROM agent_vault_access_bundle_services l
		JOIN agent_vault_access_bundles b ON b.id = l."accessBundleId" WHERE l."serviceId" = @resourceId ORDER BY b.name ASC`,
	models.KindSkill: `SELECT b.id::text, b.name FROM agent_vault_access_bundle_skills l
		JOIN agent_vault_access_bundles b ON b.id = l."accessBundleId" WHERE l."skillId" = @resourceId ORDER BY b.name ASC`,
}

func (s *postgres) AccessFacts(ctx context.Context, kind models.Kind, projectID, resourceID string, actors []member.Ref) (*models.AccessFacts, error) {
	const op = "find agent vault other access"
	f := &models.AccessFacts{Bundles: []models.NamedRef{}, BundleHolders: map[string][]string{},
		MemberGroups: map[string][]string{}, GroupNames: map[string]string{}}
	r := s.conn.Reader(pgtx.Replica)
	a := actorArgs(grantArgs(kind, projectID, resourceID), actors)
	a["everyBundleRoles"] = avmodels.RolesReachingEveryBundle

	rows, err := r.Query(ctx, bundleLinks[kind], a)
	if err != nil {
		return nil, dbErr(op, err)
	}
	bundleIDs := []string{}
	for rows.Next() {
		var b models.NamedRef
		if err := rows.Scan(&b.ID, &b.Name); err != nil {
			rows.Close()
			return nil, dbErr(op, err)
		}
		f.Bundles = append(f.Bundles, b)
		bundleIDs = append(bundleIDs, b.ID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}
	a["bundles"] = bundleIDs

	rows, err = r.Query(ctx, `SELECT "userId"::text, NULL::text, "groupId"::text, g.name FROM user_group_membership ug
		JOIN groups g ON g.id = ug."groupId" WHERE "userId" = ANY(@users::uuid[])
		UNION ALL SELECT NULL::text, "identityId"::text, "groupId"::text, g.name FROM identity_group_membership ig
		JOIN groups g ON g.id = ig."groupId" WHERE "identityId" = ANY(@identities::uuid[])`, a)
	if err != nil {
		return nil, dbErr(op, err)
	}
	groupIDs := member.IDsOf(actors, member.TypeGroup)
	for rows.Next() {
		var userID, identityID *string
		var groupID, name string
		if err := rows.Scan(&userID, &identityID, &groupID, &name); err != nil {
			rows.Close()
			return nil, dbErr(op, err)
		}
		key := refOf(userID, identityID, nil).Key()
		f.MemberGroups[key] = append(f.MemberGroups[key], groupID)
		f.GroupNames[groupID] = name
		groupIDs = append(groupIDs, groupID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}
	a["groups"] = groupIDs

	rows, err = r.Query(ctx, `SELECT m."actorUserId"::text, m."actorIdentityId"::text, m."actorGroupId"::text, r.role
		FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND m."isActive" = true
		AND (r."isTemporary" = false OR r."temporaryAccessEndTime" > now()) AND `+heldByActors, a)
	if err != nil {
		return nil, dbErr(op, err)
	}
	for rows.Next() {
		var userID, identityID, groupID *string
		var role string
		if err := rows.Scan(&userID, &identityID, &groupID, &role); err != nil {
			rows.Close()
			return nil, dbErr(op, err)
		}
		if groupID != nil {
			f.LiveGroupIDs = append(f.LiveGroupIDs, *groupID)
		}
		for _, every := range avmodels.RolesReachingEveryBundle {
			if role == every {
				f.AdminKeys = append(f.AdminKeys, refOf(userID, identityID, groupID).Key())
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}

	rows, err = r.Query(ctx, `SELECT m."scopeResourceId", m."actorUserId"::text, m."actorIdentityId"::text, m."actorGroupId"::text
		FROM memberships m WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId AND m."isActive" = true
		AND ((m."scopeResourceType" = @resourceType AND m."scopeResourceId" = @resourceId AND m."actorGroupId" IS NOT NULL)
			OR (m."scopeResourceType" = 'agent-vault-access-bundle' AND m."scopeResourceId" = ANY(@bundles::text[])))`, a)
	if err != nil {
		return nil, dbErr(op, err)
	}
	defer rows.Close()
	for rows.Next() {
		var scopeID string
		var userID, identityID, groupID *string
		if err := rows.Scan(&scopeID, &userID, &identityID, &groupID); err != nil {
			return nil, dbErr(op, err)
		}
		if scopeID == resourceID {
			f.ItemGroupIDs = append(f.ItemGroupIDs, *groupID)
			continue
		}
		f.BundleHolders[scopeID] = append(f.BundleHolders[scopeID], refOf(userID, identityID, groupID).Key())
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}
	return f, nil
}
