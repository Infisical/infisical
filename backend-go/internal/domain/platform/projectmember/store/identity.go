package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Identities interface {
	ListIdentityMembers(ctx context.Context, org uuid.UUID, project string, id *uuid.UUID, page models.IdentityPage) ([]models.IdentityMembership, int, error)
	IdentityMembershipByID(ctx context.Context, id uuid.UUID) (*access.Membership, error)
	IdentityMember(ctx context.Context, scope access.Scope, id uuid.UUID) (*access.Membership, error)
	FindIdentity(ctx context.Context, id uuid.UUID) (*models.Identity, error)
	IdentityHasOrgAccess(ctx context.Context, org, id uuid.UUID) (bool, error)
	LockIdentityOrgAccess(ctx context.Context, org, id uuid.UUID) error
}

func (s *postgres) LockIdentityOrgAccess(ctx context.Context, org, id uuid.UUID) error {
	return accessstore.NewLocksPostgres(s.conn).OrgAccess(ctx, org, []uuid.UUID{id})
}

func (s *postgres) IdentityMembershipByID(ctx context.Context, id uuid.UUID) (*access.Membership, error) {
	return accessstore.NewMembershipsPostgres(s.conn).FindByID(ctx, id, pgtx.Replica)
}

func (s *postgres) IdentityMember(ctx context.Context, scope access.Scope, id uuid.UUID) (*access.Membership, error) {
	rows, err := accessstore.NewMembershipsPostgres(s.conn).FindByActors(ctx, scope, []access.Actor{{Kind: access.ActorIdentity, ID: id}}, pgtx.Primary)
	if len(rows) == 0 || err != nil {
		return nil, err
	}
	return rows[0], nil
}

func (s *postgres) FindIdentity(ctx context.Context, id uuid.UUID) (*models.Identity, error) {
	// TODO(port): machine-identities — delegate identity lookup.
	i := models.Identity{ID: id}
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT name,"orgId","projectId" FROM identities WHERE id=$1`, id).Scan(&i.Name, &i.OrgID, &i.ProjectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	} //nolint:nilnil // Store lookups treat absence as a result.
	if err != nil {
		return nil, queryErr("FindIdentity", err)
	}
	return &i, nil
}

func (s *postgres) IdentityHasOrgAccess(ctx context.Context, org, id uuid.UUID) (bool, error) {
	var found bool
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT COALESCE(
 (SELECT "isActive" FROM memberships WHERE scope='organization' AND "scopeOrgId"=$1 AND "actorIdentityId"=$2),
 EXISTS (SELECT 1 FROM identity_group_membership g JOIN memberships m ON m."actorGroupId"=g."groupId"
  WHERE g."identityId"=$2 AND m.scope='organization' AND m."scopeOrgId"=$1 AND m."isActive"))`, org, id).Scan(&found)
	if err != nil {
		return false, queryErr("IdentityHasOrgAccess", err)
	}
	return found, nil
}

const identityMembersFrom = ` FROM memberships m JOIN identities i ON i.id=m."actorIdentityId"
 JOIN projects p ON p.id=m."scopeProjectId"
 WHERE m.scope='project' AND m."scopeOrgId"=@org AND p.id=@project
 AND (@identity::uuid IS NULL OR i.id=@identity) AND strpos(lower(i.name),lower(@search)) > 0`

func (s *postgres) ListIdentityMembers(ctx context.Context, org uuid.UUID, project string, id *uuid.UUID, page models.IdentityPage) ([]models.IdentityMembership, int, error) {
	conn := s.conn.Reader(pgtx.Replica)
	args := pgx.NamedArgs{"org": org, "project": project, "identity": id, "search": page.Search}
	var count int
	if err := conn.QueryRow(ctx, `SELECT count(*)`+identityMembersFrom, args).Scan(&count); err != nil {
		return nil, 0, queryErr("CountIdentityMembers", err)
	}
	if count == 0 {
		return []models.IdentityMembership{}, 0, nil
	}
	order := " ASC"
	if page.Descending {
		order = " DESC"
	}
	args["offset"], args["limit"] = page.Offset, page.Limit
	rows, err := conn.Query(ctx, `SELECT m.id,m."createdAt",m."updatedAt",m."lastLoginAuthMethod",m."lastLoginTime",
 i.id,i.name,i."orgId",i."projectId",p.name,
 ARRAY_REMOVE(ARRAY[
 CASE WHEN EXISTS (SELECT 1 FROM identity_universal_auths a WHERE a."identityId"=i.id) THEN 'universal-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_gcp_auths a WHERE a."identityId"=i.id) THEN 'gcp-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_alicloud_auths a WHERE a."identityId"=i.id) THEN 'alicloud-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_aws_auths a WHERE a."identityId"=i.id) THEN 'aws-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_kubernetes_auths a WHERE a."identityId"=i.id) THEN 'kubernetes-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_oci_auths a WHERE a."identityId"=i.id) THEN 'oci-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_oidc_auths a WHERE a."identityId"=i.id) THEN 'oidc-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_azure_auths a WHERE a."identityId"=i.id) THEN 'azure-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_token_auths a WHERE a."identityId"=i.id) THEN 'token-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_jwt_auths a WHERE a."identityId"=i.id) THEN 'jwt-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_ldap_auths a WHERE a."identityId"=i.id) THEN 'ldap-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_tls_cert_auths a WHERE a."identityId"=i.id) THEN 'tls-cert-auth' END,
 CASE WHEN EXISTS (SELECT 1 FROM identity_spiffe_auths a WHERE a."identityId"=i.id) THEN 'spiffe-auth' END
	],NULL)`+identityMembersFrom+` ORDER BY i.name COLLATE "C"`+order+`,m.id OFFSET @offset LIMIT NULLIF(@limit,0)`, args)
	if err != nil {
		return nil, 0, queryErr("ListIdentityMembers", err)
	}
	members := make([]models.IdentityMembership, 0)
	for rows.Next() {
		var r models.IdentityMembership
		m, i := &r.Membership, &r.Identity
		if err := rows.Scan(&m.ID, &m.CreatedAt, &m.UpdatedAt, &m.LastLoginAuthMethod, &m.LastLoginTime, &i.ID, &i.Name, &i.OrgID, &i.ProjectID, &r.ProjectName, &i.AuthMethods); err != nil {
			rows.Close()
			return nil, 0, queryErr("ListIdentityMembers", err)
		}
		m.Actor = access.Actor{Kind: access.ActorIdentity, ID: i.ID}
		m.Scope = access.ProjectScope(org, project)
		members = append(members, r)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, queryErr("ListIdentityMembers", err)
	}
	ids := make([]uuid.UUID, 0, len(members))
	for _, m := range members {
		ids = append(ids, m.Membership.ID)
	}
	roles := make(map[uuid.UUID][]models.IdentityRole, len(ids))
	rows, err = conn.Query(ctx, `SELECT mr."membershipId",mr.id,mr.role,mr."customRoleId",r.name,r.slug,mr."isTemporary",
 COALESCE(mr."temporaryMode",''),COALESCE(mr."temporaryRange",''),mr."temporaryAccessStartTime",mr."temporaryAccessEndTime"
 FROM membership_roles mr LEFT JOIN roles r ON r.id=mr."customRoleId" WHERE mr."membershipId"=ANY($1)
 ORDER BY lower(COALESCE(r.name,mr.role)),mr.id`, ids)
	if err != nil {
		return nil, 0, queryErr("ListIdentityMemberRoles", err)
	}
	defer rows.Close()
	for rows.Next() {
		var mid uuid.UUID
		var r models.IdentityRole
		if err := rows.Scan(&mid, &r.ID, &r.Role, &r.CustomRoleID, &r.CustomName, &r.CustomSlug, &r.IsTemporary, &r.TemporaryMode, &r.TemporaryRange, &r.TemporaryAccessStartTime, &r.TemporaryAccessEndTime); err != nil {
			return nil, 0, queryErr("ListIdentityMemberRoles", err)
		}
		roles[mid] = append(roles[mid], r)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, queryErr("ListIdentityMemberRoles", err)
	}
	out := make([]models.IdentityMembership, 0, len(members))
	for _, m := range members {
		m.Roles = roles[m.Membership.ID]
		if len(m.Roles) > 0 {
			out = append(out, m)
		}
	}
	return out, count, nil
}
