package store

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// orgAccessLockEscalation is how many actors one change may lock one by one before it takes the org's lock instead.
const orgAccessLockEscalation = 500

func collectSet(rows pgx.Rows, op string) (map[string]bool, error) {
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, dbErr(op, err)
	}
	set := make(map[string]bool, len(ids))
	for _, id := range ids {
		set[id] = true
	}
	return set, nil
}

func (s *postgres) UserIDsByUsername(ctx context.Context, usernames []string) (map[string]string, error) {
	out := map[string]string{}
	if len(usernames) == 0 {
		return out, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT username, id::text FROM users WHERE username = ANY(@usernames)`, pgx.NamedArgs{"usernames": usernames})
	if err != nil {
		return nil, dbErr("UserIDsByUsername", err)
	}
	defer rows.Close()
	for rows.Next() {
		var username, id string
		if err := rows.Scan(&username, &id); err != nil {
			return nil, dbErr("UserIDsByUsername", err)
		}
		out[username] = id
	}
	return out, dbErrOrNil("UserIDsByUsername", rows.Err())
}

func dbErrOrNil(op string, err error) error {
	if err != nil {
		return dbErr(op, err)
	}
	return nil
}

func (s *postgres) UsersByAlias(ctx context.Context, orgID string, identifiers []string) (map[string][]string, error) {
	out := map[string][]string{}
	if len(identifiers) == 0 {
		return out, nil
	}
	// TODO(port): user-accounts — delegate alias resolution to the federated accounts service.
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT DISTINCT a."externalId", a."userId"::text FROM user_aliases a
		JOIN organizations o ON o.id = @orgId
		JOIN users u ON u.id = a."userId" AND NOT u."isGhost"
		WHERE a."externalId" = ANY(@identifiers) AND a."aliasType" IN ('oidc', 'saml', 'ldap')
		  AND (a."orgId" = o.id OR a."orgId" = o."rootOrgId")
		ORDER BY 2`, pgx.NamedArgs{"orgId": orgID, "identifiers": identifiers})
	if err != nil {
		return nil, dbErr("UsersByAlias", err)
	}
	defer rows.Close()
	for rows.Next() {
		var identifier, userID string
		if err := rows.Scan(&identifier, &userID); err != nil {
			return nil, dbErr("UsersByAlias", err)
		}
		out[identifier] = append(out[identifier], userID)
	}
	return out, dbErrOrNil("UsersByAlias", rows.Err())
}

func (s *postgres) OrgStanding(ctx context.Context, orgID string, actors []models.Ref) (*models.OrgStanding, error) {
	groups := models.IDsOf(actors, models.TypeGroup)
	identities := models.IDsOf(actors, models.TypeMachineIdentity)
	users := models.IDsOf(actors, models.TypeUser)
	reader := s.conn.Reader(pgtx.Replica)
	a := pgx.NamedArgs{"orgId": orgID, "groups": groups, "identities": identities, "users": users}
	orgRows := func(column, ids, extra string) (map[string]bool, error) {
		rows, err := reader.Query(ctx, `SELECT DISTINCT `+column+`::text FROM memberships
			WHERE scope = 'organization' AND "scopeOrgId" = @orgId AND `+column+` = ANY(@`+ids+`)`+extra, a)
		if err != nil {
			return nil, dbErr("OrgStanding", err)
		}
		return collectSet(rows, "OrgStanding")
	}
	var st models.OrgStanding
	var err error
	if st.ActiveGroups, err = orgRows(`"actorGroupId"`, "groups", ` AND "isActive"`); err != nil {
		return nil, err
	}
	if st.IdentitiesWithRow, err = orgRows(`"actorIdentityId"`, "identities", ""); err != nil {
		return nil, err
	}
	if st.UsersWithRow, err = orgRows(`"actorUserId"`, "users", ""); err != nil {
		return nil, err
	}
	if st.ActiveUsers, st.ActiveIdentities, err = activeOrgAccess(ctx, reader, orgID, users, identities); err != nil {
		return nil, err
	}
	if st.IdentityProject, err = s.IdentityProjects(ctx, identities); err != nil {
		return nil, err
	}
	return &st, nil
}

// activeOrgAccess is the actors with an active org row of their own, or with no row of their own and an active group
// into the org.
func activeOrgAccess(ctx context.Context, q pg.Querier, orgID string, users, identities []string) (map[string]bool, map[string]bool, error) {
	active := func(ids []string, column, groupTable, groupColumn string) (map[string]bool, error) {
		if len(ids) == 0 {
			return map[string]bool{}, nil
		}
		rows, err := q.Query(ctx, `
			SELECT m.`+column+`::text FROM memberships m
			WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m.`+column+` = ANY(@ids) AND m."isActive"
			UNION
			SELECT gm.`+groupColumn+`::text FROM memberships m
			JOIN `+groupTable+` gm ON gm."groupId" = m."actorGroupId"
			WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive" AND gm.`+groupColumn+` = ANY(@ids)
			  AND NOT EXISTS (SELECT 1 FROM memberships d WHERE d.scope = 'organization' AND d."scopeOrgId" = @orgId
			    AND d.`+column+` = gm.`+groupColumn+`)`,
			pgx.NamedArgs{"orgId": orgID, "ids": ids})
		if err != nil {
			return nil, dbErr("ActiveOrgAccess", err)
		}
		return collectSet(rows, "ActiveOrgAccess")
	}
	activeUsers, err := active(users, `"actorUserId"`, "user_group_membership", `"userId"`)
	if err != nil {
		return nil, nil, err
	}
	activeIdentities, err := active(identities, `"actorIdentityId"`, "identity_group_membership", `"identityId"`)
	if err != nil {
		return nil, nil, err
	}
	return activeUsers, activeIdentities, nil
}

func (s *postgres) ActorNames(ctx context.Context, actors []models.Ref) (map[string]models.Name, error) {
	out := map[string]models.Name{}
	if len(actors) == 0 {
		return out, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT 'user', id::text, username, email FROM users WHERE id = ANY(@users::uuid[])
		UNION ALL SELECT 'group', id::text, name, NULL FROM groups WHERE id = ANY(@groups::uuid[])
		UNION ALL SELECT 'machineIdentity', id::text, name, NULL FROM identities WHERE id = ANY(@identities::uuid[])`,
		pgx.NamedArgs{"users": models.IDsOf(actors, models.TypeUser), "groups": models.IDsOf(actors, models.TypeGroup),
			"identities": models.IDsOf(actors, models.TypeMachineIdentity)})
	if err != nil {
		return nil, dbErr("ActorNames", err)
	}
	defer rows.Close()
	for rows.Next() {
		var kind, id string
		var name models.Name
		if err := rows.Scan(&kind, &id, &name.Name, &name.Email); err != nil {
			return nil, dbErr("ActorNames", err)
		}
		out[models.Ref{Type: models.Type(kind), ID: id}.Key()] = name
	}
	return out, dbErrOrNil("ActorNames", rows.Err())
}

func (s *postgres) IdentityProjects(ctx context.Context, identityIDs []string) (map[string]string, error) {
	out := map[string]string{}
	if len(identityIDs) == 0 {
		return out, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT id::text, "projectId" FROM identities WHERE id = ANY(@ids::uuid[]) AND "projectId" IS NOT NULL`,
		pgx.NamedArgs{"ids": identityIDs})
	if err != nil {
		return nil, dbErr("IdentityProjects", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, project string
		if err := rows.Scan(&id, &project); err != nil {
			return nil, dbErr("IdentityProjects", err)
		}
		out[id] = project
	}
	return out, dbErrOrNil("IdentityProjects", rows.Err())
}

func (s *postgres) FindMemberships(ctx context.Context, projectID string, actors []models.Ref) (map[string]models.Membership, error) {
	out := map[string]models.Membership{}
	if len(actors) == 0 {
		return out, nil
	}
	// Primary: the result decides a write, and inside a change it runs in the change's transaction.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT m.id::text, m."actorUserId"::text, m."actorIdentityId"::text, m."actorGroupId"::text, m."createdAt",
			COALESCE(array_agg(r.role ORDER BY r."createdAt", r.id) FILTER (WHERE r.id IS NOT NULL), '{}')
		FROM memberships m LEFT JOIN membership_roles r ON r."membershipId" = m.id
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId
		  AND (m."actorUserId" = ANY(@users::uuid[]) OR m."actorGroupId" = ANY(@groups::uuid[])
		    OR m."actorIdentityId" = ANY(@identities::uuid[]))
		GROUP BY m.id`,
		pgx.NamedArgs{"projectId": projectID, "users": models.IDsOf(actors, models.TypeUser),
			"groups": models.IDsOf(actors, models.TypeGroup), "identities": models.IDsOf(actors, models.TypeMachineIdentity)})
	if err != nil {
		return nil, dbErr("FindMemberships", err)
	}
	defer rows.Close()
	for rows.Next() {
		var m models.Membership
		var userID, identityID, groupID *string
		if err := rows.Scan(&m.ID, &userID, &identityID, &groupID, &m.CreatedAt, &m.Roles); err != nil {
			return nil, dbErr("FindMemberships", err)
		}
		switch {
		case userID != nil:
			m.Actor = models.Ref{Type: models.TypeUser, ID: *userID}
		case identityID != nil:
			m.Actor = models.Ref{Type: models.TypeMachineIdentity, ID: *identityID}
		case groupID != nil:
			m.Actor = models.Ref{Type: models.TypeGroup, ID: *groupID}
		}
		out[m.Actor.Key()] = m
	}
	return out, dbErrOrNil("FindMemberships", rows.Err())
}

func (s *postgres) LockAdmins(ctx context.Context, projectID string) error {
	_, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, keystore.PgLockLastAdminGuard("project", projectID))
	return dbErrOrNil("LockAdmins", err)
}

func (s *postgres) LockOrgAccess(ctx context.Context, orgID string, userIDs, identityIDs []string) (map[string]bool, map[string]bool, error) {
	if len(userIDs) == 0 && len(identityIDs) == 0 {
		return map[string]bool{}, map[string]bool{}, nil
	}
	w := s.conn.Writer()
	var scopeOrg string
	if err := w.QueryRow(ctx, `SELECT COALESCE("rootOrgId", id)::text FROM organizations WHERE id = @orgId`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&scopeOrg); err != nil && err != pgx.ErrNoRows {
		return nil, nil, dbErr("LockOrgAccess", err)
	}
	if scopeOrg == "" {
		scopeOrg = orgID
	}
	names := map[string]bool{}
	for _, id := range append(append([]string{}, userIDs...), identityIDs...) {
		names[strings.ToLower(id)] = true
	}
	keys := make([]int64, 0, len(names))
	sorted := make([]string, 0, len(names))
	for name := range names {
		sorted = append(sorted, name)
	}
	sort.Strings(sorted)
	for _, name := range sorted {
		keys = append(keys, keystore.PgLockOrgAccessReconcile(name))
	}
	scopeKey := keystore.PgLockOrgAccessReconcileScope(strings.ToLower(scopeOrg))
	if len(keys) > orgAccessLockEscalation {
		if _, err := w.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, scopeKey); err != nil {
			return nil, nil, dbErr("LockOrgAccess", err)
		}
	} else {
		if _, err := w.Exec(ctx, `SELECT pg_advisory_xact_lock_shared($1)`, scopeKey); err != nil {
			return nil, nil, dbErr("LockOrgAccess", err)
		}
		if _, err := w.Exec(ctx, `SELECT pg_advisory_xact_lock(k) FROM unnest($1::bigint[]) AS k`, keys); err != nil {
			return nil, nil, dbErr("LockOrgAccess", err)
		}
	}
	return activeOrgAccess(ctx, w, orgID, userIDs, identityIDs)
}

const liveAdmins = `FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
	WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND m."isActive" AND r.role = 'admin'
	  AND (NOT r."isTemporary" OR r."temporaryAccessEndTime" > now())`

func (s *postgres) CountLiveAdmins(ctx context.Context, projectID string, ids []string, outside bool) (int, error) {
	filter := ` AND m.id = ANY(@ids::uuid[])`
	if outside {
		filter = ` AND NOT (m.id = ANY(@ids::uuid[]))`
	}
	var n int
	err := s.conn.Writer().QueryRow(ctx, `SELECT count(DISTINCT m.id) `+liveAdmins+filter,
		pgx.NamedArgs{"projectId": projectID, "ids": ids}).Scan(&n)
	return n, dbErrOrNil("CountLiveAdmins", err)
}

func (s *postgres) CreateMemberships(ctx context.Context, orgID, projectID string, actors []models.Ref, role string) (map[string]time.Time, error) {
	out := map[string]time.Time{}
	w := s.conn.Writer()
	for _, a := range actors {
		var id string
		var created time.Time
		err := w.QueryRow(ctx, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", `+actorColumn[a.Type]+`, "isActive")
			VALUES ('project', @orgId, @projectId, @actorId, true) RETURNING id::text, "createdAt"`,
			pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "actorId": a.ID}).Scan(&id, &created)
		if err != nil {
			return nil, dbErr("CreateMemberships", err)
		}
		if _, err := w.Exec(ctx, `INSERT INTO membership_roles ("membershipId", role) VALUES (@id, @role)`,
			pgx.NamedArgs{"id": id, "role": role}); err != nil {
			return nil, dbErr("CreateMemberships", err)
		}
		out[a.Key()] = created
	}
	return out, nil
}

func (s *postgres) DeleteAccessRequests(ctx context.Context, projectID string, userIDs []string) error {
	if len(userIDs) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM project_access_requests WHERE "projectId" = @projectId AND "requesterUserId" = ANY(@users::uuid[])`,
		pgx.NamedArgs{"projectId": projectID, "users": userIDs})
	return dbErrOrNil("DeleteAccessRequests", err)
}

func (s *postgres) ReplaceRoles(ctx context.Context, membershipIDs []string, role string) error {
	w := s.conn.Writer()
	a := pgx.NamedArgs{"ids": membershipIDs, "role": role}
	if _, err := w.Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" = ANY(@ids::uuid[])`, a); err != nil {
		return dbErr("ReplaceRoles", err)
	}
	_, err := w.Exec(ctx, `INSERT INTO membership_roles ("membershipId", role) SELECT unnest(@ids::uuid[]), @role`, a)
	return dbErrOrNil("ReplaceRoles", err)
}

func (s *postgres) LockMemberships(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `SELECT id FROM memberships WHERE id = ANY(@ids::uuid[]) ORDER BY id FOR UPDATE`, pgx.NamedArgs{"ids": ids})
	return dbErrOrNil("LockMemberships", err)
}

func (s *postgres) DeleteGrants(ctx context.Context, projectID string, actors []models.Ref) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM memberships
		WHERE scope = 'resource' AND "scopeProjectId" = @projectId AND "scopeResourceType" = ANY(@types)
		  AND ("actorUserId" = ANY(@users::uuid[]) OR "actorGroupId" = ANY(@groups::uuid[]) OR "actorIdentityId" = ANY(@identities::uuid[]))`,
		pgx.NamedArgs{"projectId": projectID, "types": avmodels.GrantResourceTypes, "users": models.IDsOf(actors, models.TypeUser),
			"groups": models.IDsOf(actors, models.TypeGroup), "identities": models.IDsOf(actors, models.TypeMachineIdentity)})
	return dbErrOrNil("DeleteGrants", err)
}

func (s *postgres) DeleteMemberships(ctx context.Context, ids []string) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE id = ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
	return dbErrOrNil("DeleteMemberships", err)
}

// A group's grants count only while the group holds a live role in the project, as reach counts them.
const clearPersonalValues = `
WITH live_groups AS (
	SELECT m."actorGroupId" FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
	WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND m."isActive" AND m."actorGroupId" IS NOT NULL
	  AND (NOT r."isTemporary" OR r."temporaryAccessEndTime" > now())
)
DELETE FROM agent_vault_personal_values v
WHERE (v."userId" = ANY(@users::uuid[]) OR v."identityId" = ANY(@identities::uuid[]))
  AND EXISTS (
	SELECT 1 FROM agent_vault_services s
	WHERE s."projectId" = @projectId AND s.id = v."serviceId" AND (@serviceIds::uuid[] IS NULL OR s.id = ANY(@serviceIds::uuid[]))
	  AND NOT EXISTS (
		SELECT 1 FROM memberships g JOIN agent_vault_access_bundle_services bs ON bs."accessBundleId"::text = g."scopeResourceId"
		WHERE bs."serviceId" = s.id AND g.scope = 'resource' AND g."scopeProjectId" = @projectId
		  AND g."scopeResourceType" = 'agent-vault-access-bundle' AND ` + heldByValueOwner + `)
	  AND NOT EXISTS (
		SELECT 1 FROM memberships g
		WHERE g.scope = 'resource' AND g."scopeProjectId" = @projectId AND g."scopeResourceType" = 'agent-vault-service'
		  AND g."scopeResourceId" = s.id::text AND ` + heldByValueOwner + `))
  AND NOT EXISTS (
	SELECT 1 FROM memberships g JOIN membership_roles r ON r."membershipId" = g.id
	WHERE g.scope = 'project' AND g."scopeProjectId" = @projectId AND g."isActive" AND r.role = ANY(@everyBundleRoles)
	  AND (NOT r."isTemporary" OR r."temporaryAccessEndTime" > now()) AND ` + heldByValueOwner + `)`

const heldByValueOwner = `(g."actorUserId" = v."userId" OR g."actorIdentityId" = v."identityId"
	OR g."actorGroupId" IN (SELECT ug."groupId" FROM user_group_membership ug WHERE ug."userId" = v."userId" AND ug."groupId" IN (SELECT * FROM live_groups))
	OR g."actorGroupId" IN (SELECT ig."groupId" FROM identity_group_membership ig WHERE ig."identityId" = v."identityId" AND ig."groupId" IN (SELECT * FROM live_groups)))`

func (s *postgres) ClearPersonalValues(ctx context.Context, projectID string, actors []models.Ref, serviceIDs []string) error {
	w := s.conn.Writer()
	if _, err := w.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, keystore.PgLockClearAgentVaultPersonalValues(projectID)); err != nil {
		return dbErr("ClearPersonalValues", err)
	}
	a := pgx.NamedArgs{"projectId": projectID, "users": models.IDsOf(actors, models.TypeUser),
		"identities": models.IDsOf(actors, models.TypeMachineIdentity), "groups": models.IDsOf(actors, models.TypeGroup),
		"everyBundleRoles": avmodels.RolesReachingEveryBundle, "serviceIds": serviceIDs}
	var users, identities []string
	if err := w.QueryRow(ctx, `SELECT
		ARRAY(SELECT DISTINCT x::text FROM unnest(@users::uuid[] || ARRAY(SELECT "userId" FROM user_group_membership WHERE "groupId" = ANY(@groups::uuid[]))) x),
		ARRAY(SELECT DISTINCT x::text FROM unnest(@identities::uuid[] || ARRAY(SELECT "identityId" FROM identity_group_membership WHERE "groupId" = ANY(@groups::uuid[]))) x)`,
		a).Scan(&users, &identities); err != nil {
		return dbErr("ClearPersonalValues", err)
	}
	if len(users) == 0 && len(identities) == 0 {
		return nil
	}
	a["users"], a["identities"] = users, identities
	_, err := w.Exec(ctx, clearPersonalValues, a)
	return dbErrOrNil("ClearPersonalValues", err)
}
