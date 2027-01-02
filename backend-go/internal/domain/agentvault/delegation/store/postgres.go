package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/delegation/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to %s", op).WithErrf("delegation.%s: %w", op, err)
}

// namesSomeone keeps a delegation only while it covers someone: every member, or a subject it still names.
const namesSomeone = ` AND (d.scope = 'all-members' OR EXISTS (SELECT 1 FROM agent_vault_delegation_subjects s WHERE s."delegationId" = d.id))`

func (s *postgres) FindViews(ctx context.Context, projectID string, identityIDs []string, page Page) ([]models.View, int, error) {
	const op = "find Agent Vault delegations"
	q := s.conn.Reader(pgtx.Replica)
	a := pgx.NamedArgs{"projectId": projectID, "identityIds": identityIDs, "limit": nil, "offset": page.Offset}
	if page.Limit > 0 {
		a["limit"] = page.Limit
	}
	from := ` FROM agent_vault_delegations d JOIN identities i ON i.id = d."identityId" WHERE d."projectId" = @projectId
		AND (@identityIds::uuid[] IS NULL OR d."identityId" = ANY(@identityIds::uuid[]))` + namesSomeone
	var total int
	if err := q.QueryRow(ctx, `SELECT count(d.id)`+from, a).Scan(&total); err != nil {
		return nil, 0, dbErr(op, err)
	}
	rows, err := q.Query(ctx, `SELECT d.id::text, d."identityId"::text, i.name, d.scope, d."createdAt", d."updatedAt"`+from+`
		ORDER BY i.name ASC, d.id ASC LIMIT @limit OFFSET @offset`, a)
	if err != nil {
		return nil, 0, dbErr(op, err)
	}
	views := []models.View{}
	index := map[string]int{}
	ids := []string{}
	for rows.Next() {
		v := models.View{Users: []models.User{}, Groups: []models.Group{}}
		if err := rows.Scan(&v.ID, &v.MachineIdentity.ID, &v.MachineIdentity.Name, &v.Scope, &v.CreatedAt, &v.UpdatedAt); err != nil {
			rows.Close()
			return nil, 0, dbErr(op, err)
		}
		index[v.ID] = len(views)
		views = append(views, v)
		ids = append(ids, v.ID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, dbErr(op, err)
	}
	if len(ids) == 0 {
		return views, total, nil
	}
	rows, err = q.Query(ctx, `SELECT s."delegationId"::text, m."actorUserId"::text, m."actorGroupId"::text, s."createdAt",
		u.username, u.email, u."firstName", u."lastName", g.name
		FROM agent_vault_delegation_subjects s JOIN memberships m ON m.id = s."membershipId"
		LEFT JOIN users u ON u.id = m."actorUserId" LEFT JOIN groups g ON g.id = m."actorGroupId"
		WHERE s."delegationId" = ANY(@ids::uuid[]) ORDER BY u.username ASC, g.name ASC`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, 0, dbErr(op, err)
	}
	defer rows.Close()
	for rows.Next() {
		var delegationID string
		var userID, groupID, username, email, firstName, lastName, groupName *string
		var u models.User
		if err := rows.Scan(&delegationID, &userID, &groupID, &u.AddedAt, &username, &email, &firstName, &lastName, &groupName); err != nil {
			return nil, 0, dbErr(op, err)
		}
		v := &views[index[delegationID]]
		switch {
		case userID != nil && username != nil:
			u.ID, u.Username, u.Email, u.FirstName, u.LastName = *userID, *username, email, firstName, lastName
			v.Users = append(v.Users, u)
		case groupID != nil && groupName != nil:
			v.Groups = append(v.Groups, models.Group{ID: *groupID, Name: *groupName, AddedAt: u.AddedAt})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, 0, dbErr(op, err)
	}
	return views, total, nil
}

func (s *postgres) FindForIdentity(ctx context.Context, projectID, identityID string) (*models.Row, error) {
	return s.row(ctx, s.conn.Reader(pgtx.Replica), "find Agent Vault delegation", `SELECT d.id::text, d.scope FROM agent_vault_delegations d
		WHERE d."projectId" = @projectId AND d."identityId" = @identityId`+namesSomeone+` LIMIT 1`, projectID, identityID)
}

func (s *postgres) row(ctx context.Context, q pg.Querier, op, query, projectID, identityID string) (*models.Row, error) {
	var r models.Row
	err := q.QueryRow(ctx, query, pgx.NamedArgs{"projectId": projectID, "identityId": identityID}).Scan(&r.ID, &r.Scope)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return &r, nil
}

func (s *postgres) IdentityMembershipID(ctx context.Context, projectID, identityID string) (string, error) {
	var id string
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT id::text FROM memberships
		WHERE scope = 'project' AND "scopeProjectId" = @projectId AND "actorIdentityId" = @identityId LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "identityId": identityID}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", dbErr("find Agent Vault identity membership", err)
	}
	return id, nil
}

func (s *postgres) items(ctx context.Context, q pg.Querier, op, query string, a pgx.NamedArgs) ([]models.Item, error) {
	rows, err := q.Query(ctx, query, a)
	if err != nil {
		return nil, dbErr(op, err)
	}
	defer rows.Close()
	out := []models.Item{}
	for rows.Next() {
		var it models.Item
		var name *string
		if err := rows.Scan(&it.ID, &name); err != nil {
			return nil, dbErr(op, err)
		}
		if name != nil {
			it.Name = *name
		}
		out = append(out, it)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}
	return out, nil
}

func (s *postgres) links(ctx context.Context, q pg.Querier, op, query string, a pgx.NamedArgs) (map[string][]string, error) {
	rows, err := q.Query(ctx, query, a)
	if err != nil {
		return nil, dbErr(op, err)
	}
	defer rows.Close()
	out := map[string][]string{}
	for rows.Next() {
		var item, bundle string
		if err := rows.Scan(&item, &bundle); err != nil {
			return nil, dbErr(op, err)
		}
		out[item] = append(out[item], bundle)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}
	return out, nil
}

func (s *postgres) Catalog(ctx context.Context, projectID string) (*models.Catalog, error) {
	const op = "find Agent Vault delegation catalog"
	q := s.conn.Reader(pgtx.Replica)
	a := pgx.NamedArgs{"projectId": projectID}
	c := &models.Catalog{}
	var err error
	if c.Bundles, err = s.items(ctx, q, op, `SELECT id::text, name FROM agent_vault_access_bundles WHERE "projectId" = @projectId ORDER BY name ASC`, a); err != nil {
		return nil, err
	}
	if c.Services, err = s.items(ctx, q, op, `SELECT id::text, name FROM agent_vault_services WHERE "projectId" = @projectId AND "sessionId" IS NULL ORDER BY name ASC`, a); err != nil {
		return nil, err
	}
	if c.Skills, err = s.items(ctx, q, op, `SELECT id::text, name FROM agent_vault_skills WHERE "projectId" = @projectId AND "sessionId" IS NULL ORDER BY name ASC`, a); err != nil {
		return nil, err
	}
	if c.ServiceBundles, err = s.links(ctx, q, op, `SELECT l."serviceId"::text, l."accessBundleId"::text FROM agent_vault_access_bundle_services l
		JOIN agent_vault_services sv ON sv.id = l."serviceId" WHERE sv."projectId" = @projectId`, a); err != nil {
		return nil, err
	}
	if c.SkillBundles, err = s.links(ctx, q, op, `SELECT l."skillId"::text, l."accessBundleId"::text FROM agent_vault_access_bundle_skills l
		JOIN agent_vault_skills sk ON sk.id = l."skillId" WHERE sk."projectId" = @projectId`, a); err != nil {
		return nil, err
	}
	return c, nil
}

func (s *postgres) GroupReaches(ctx context.Context, projectID string, groupIDs []string) (map[string]avmodels.Reach, error) {
	const op = "find Agent Vault group reach"
	out := map[string]avmodels.Reach{}
	if len(groupIDs) == 0 {
		return out, nil
	}
	q := s.conn.Reader(pgtx.Replica)
	a := pgx.NamedArgs{"projectId": projectID, "groups": groupIDs, "everyBundleRoles": avmodels.RolesReachingEveryBundle}
	rows, err := q.Query(ctx, `SELECT m."actorGroupId"::text, bool_or(r.role = ANY(@everyBundleRoles))
		FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND m."isActive" = true AND m."actorGroupId" = ANY(@groups::uuid[])
		AND (r."isTemporary" = false OR r."temporaryAccessEndTime" > now()) GROUP BY m."actorGroupId"`, a)
	if err != nil {
		return nil, dbErr(op, err)
	}
	live := map[string]bool{}
	for rows.Next() {
		var groupID string
		var everything bool
		if err := rows.Scan(&groupID, &everything); err != nil {
			rows.Close()
			return nil, dbErr(op, err)
		}
		live[groupID] = everything
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}
	rows, err = q.Query(ctx, `SELECT m."actorGroupId"::text, m."scopeResourceType", m."scopeResourceId", m."isActive"
		FROM memberships m WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId
		AND m."actorGroupId" = ANY(@groups::uuid[]) AND m."scopeResourceType" = ANY(@types)`,
		pgx.NamedArgs{"projectId": projectID, "groups": groupIDs, "types": avmodels.GrantResourceTypes})
	if err != nil {
		return nil, dbErr(op, err)
	}
	defer rows.Close()
	grants := map[string][]avmodels.ResourceGrant{}
	for rows.Next() {
		var groupID string
		var g avmodels.ResourceGrant
		if err := rows.Scan(&groupID, &g.ResourceType, &g.ResourceID, &g.IsActive); err != nil {
			return nil, dbErr(op, err)
		}
		grants[groupID] = append(grants[groupID], g)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}
	for _, id := range groupIDs {
		everything, ok := live[id]
		switch {
		case !ok:
			out[id] = avmodels.HeldGrants(nil, nil)
		case everything:
			out[id] = avmodels.EverythingReach()
		default:
			out[id] = avmodels.HeldGrants(grants[id], nil)
		}
	}
	return out, nil
}

func (s *postgres) LockMemberships(ctx context.Context, projectID, identityID string, userIDs, groupIDs []string) ([]models.Membership, error) {
	const op = "lock Agent Vault memberships for a delegation"
	w := s.conn.Writer()
	a := pgx.NamedArgs{"projectId": projectID, "identityId": identityID, "users": userIDs, "groups": groupIDs}
	for _, lock := range []string{
		`SELECT id FROM identities WHERE id = @identityId FOR KEY SHARE`,
		`SELECT id FROM users WHERE id = ANY(@users::uuid[]) ORDER BY id FOR KEY SHARE`,
		`SELECT id FROM groups WHERE id = ANY(@groups::uuid[]) ORDER BY id FOR KEY SHARE`,
	} {
		if _, err := w.Exec(ctx, lock, a); err != nil {
			return nil, dbErr(op, err)
		}
	}
	rows, err := w.Query(ctx, `SELECT id::text, "actorIdentityId"::text, "actorUserId"::text, "actorGroupId"::text FROM memberships
		WHERE scope = 'project' AND "scopeProjectId" = @projectId AND ("actorIdentityId" = @identityId
			OR "actorUserId" = ANY(@users::uuid[]) OR "actorGroupId" = ANY(@groups::uuid[]))
		ORDER BY id FOR SHARE`, a)
	if err != nil {
		return nil, dbErr(op, err)
	}
	defer rows.Close()
	out := []models.Membership{}
	for rows.Next() {
		var m models.Membership
		if err := rows.Scan(&m.ID, &m.IdentityID, &m.UserID, &m.GroupID); err != nil {
			return nil, dbErr(op, err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(op, err)
	}
	return out, nil
}

func (s *postgres) UsersInProjectThroughGroup(ctx context.Context, projectID string, userIDs []string) (map[string]bool, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT DISTINCT ug."userId"::text FROM user_group_membership ug
		JOIN memberships m ON m."actorGroupId" = ug."groupId" AND m.scope = 'project' AND m."scopeProjectId" = @projectId
		WHERE ug."userId" = ANY(@users::uuid[])`, pgx.NamedArgs{"projectId": projectID, "users": userIDs})
	if err != nil {
		return nil, dbErr("find Agent Vault group members", err)
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, dbErr("find Agent Vault group members", err)
		}
		out[id] = true
	}
	return out, dbErrOrNil("find Agent Vault group members", rows.Err())
}

func dbErrOrNil(op string, err error) error {
	if err != nil {
		return dbErr(op, err)
	}
	return nil
}

func (s *postgres) LockForIdentity(ctx context.Context, projectID, identityID string) (*models.Row, error) {
	return s.row(ctx, s.conn.Writer(), "lock Agent Vault delegation", `SELECT id::text, scope FROM agent_vault_delegations
		WHERE "projectId" = @projectId AND "identityId" = @identityId LIMIT 1 FOR UPDATE`, projectID, identityID)
}

func (s *postgres) DeleteIfNamesNoOne(ctx context.Context, projectID, identityID string) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM agent_vault_delegations d WHERE d."projectId" = @projectId
		AND d."identityId" = @identityId AND d.scope = 'selected'
		AND NOT EXISTS (SELECT 1 FROM agent_vault_delegation_subjects s WHERE s."delegationId" = d.id)`,
		pgx.NamedArgs{"projectId": projectID, "identityId": identityID})
	return dbErrOrNil("delete emptied Agent Vault delegation", err)
}

func (s *postgres) UpsertScope(ctx context.Context, projectID, identityID, membershipID string, scope models.Scope) (*models.Row, error) {
	var r models.Row
	err := s.conn.Writer().QueryRow(ctx, `INSERT INTO agent_vault_delegations ("projectId", "identityId", "membershipId", scope)
		VALUES (@projectId, @identityId, @membershipId, @scope)
		ON CONFLICT ("membershipId") DO UPDATE SET scope = EXCLUDED.scope RETURNING id::text, scope`,
		pgx.NamedArgs{"projectId": projectID, "identityId": identityID, "membershipId": membershipID, "scope": string(scope)}).Scan(&r.ID, &r.Scope)
	if err != nil {
		return nil, dbErr("upsert Agent Vault delegation", err)
	}
	return &r, nil
}

func (s *postgres) InsertSelectedIfMissing(ctx context.Context, projectID, identityID, membershipID string) error {
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO agent_vault_delegations ("projectId", "identityId", "membershipId", scope)
		VALUES (@projectId, @identityId, @membershipId, 'selected') ON CONFLICT ("membershipId") DO NOTHING`,
		pgx.NamedArgs{"projectId": projectID, "identityId": identityID, "membershipId": membershipID})
	return dbErrOrNil("create Agent Vault delegation", err)
}

func (s *postgres) SubjectMembershipIDs(ctx context.Context, delegationID string) (map[string]string, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT id::text, "membershipId"::text FROM agent_vault_delegation_subjects
		WHERE "delegationId" = @id`, pgx.NamedArgs{"id": delegationID})
	if err != nil {
		return nil, dbErr("find Agent Vault delegation subjects", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, membershipID string
		if err := rows.Scan(&id, &membershipID); err != nil {
			return nil, dbErr("find Agent Vault delegation subjects", err)
		}
		out[id] = membershipID
	}
	return out, dbErrOrNil("find Agent Vault delegation subjects", rows.Err())
}

func (s *postgres) DeleteSubjects(ctx context.Context, subjectIDs []string) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM agent_vault_delegation_subjects WHERE id = ANY(@ids::uuid[])`,
		pgx.NamedArgs{"ids": subjectIDs})
	return dbErrOrNil("delete Agent Vault delegation subjects", err)
}

func (s *postgres) InsertSubjects(ctx context.Context, delegationID string, membershipIDs []string) (int, error) {
	if len(membershipIDs) == 0 {
		return 0, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `INSERT INTO agent_vault_delegation_subjects ("delegationId", "membershipId")
		SELECT @id, unnest(@memberships::uuid[]) ON CONFLICT ("membershipId", "delegationId") DO NOTHING`,
		pgx.NamedArgs{"id": delegationID, "memberships": membershipIDs})
	if err != nil {
		return 0, dbErr("add Agent Vault delegation subjects", err)
	}
	return int(tag.RowsAffected()), nil
}

func (s *postgres) RemoveSubjectsByActors(ctx context.Context, delegationID string, userIDs, groupIDs []string) (int, error) {
	if len(userIDs) == 0 && len(groupIDs) == 0 {
		return 0, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM agent_vault_delegation_subjects WHERE "delegationId" = @id AND "membershipId" IN (
		SELECT id FROM memberships WHERE "actorUserId" = ANY(@users::uuid[]) OR "actorGroupId" = ANY(@groups::uuid[]))`,
		pgx.NamedArgs{"id": delegationID, "users": userIDs, "groups": groupIDs})
	if err != nil {
		return 0, dbErr("remove users and groups from an Agent Vault delegation", err)
	}
	return int(tag.RowsAffected()), nil
}

func (s *postgres) MarkChanged(ctx context.Context, delegationID string) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE agent_vault_delegations SET "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": delegationID})
	return dbErrOrNil("mark Agent Vault delegation changed", err)
}

func (s *postgres) Delete(ctx context.Context, delegationID string) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM agent_vault_delegations WHERE id = @id`, pgx.NamedArgs{"id": delegationID})
	if err != nil {
		return false, dbErr("delete Agent Vault delegation", err)
	}
	return tag.RowsAffected() > 0, nil
}
