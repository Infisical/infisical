package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	access "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	FindUser(context.Context, uuid.UUID) (*models.UserView, error)
	FindGroupLink(context.Context, uuid.UUID, uuid.UUID) (*ac.Membership, error)
	LockGroup(context.Context, uuid.UUID) error
	ListApproverPolicies(context.Context, uuid.UUID, uuid.UUID) ([]string, error)
	NeedsLegacyCleanup(context.Context, uuid.UUID, uuid.UUID) (bool, error)
	DeleteGroupLink(context.Context, uuid.UUID, uuid.UUID, uuid.UUID, time.Time) (*models.GroupLink, error)
	ListGroupMemberships(context.Context, uuid.UUID, models.GroupMembershipFilter) ([]models.GroupMembership, int, error)
	FindGroupMembership(context.Context, uuid.UUID, uuid.UUID) (*models.GroupMembership, error)
}

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn} }

func (s *postgres) FindUser(ctx context.Context, id uuid.UUID) (*models.UserView, error) {
	var m models.UserView
	db := s.conn.Reader(pgtx.Replica)
	err := db.QueryRow(ctx, `SELECT m.id,m."scopeOrgId",u.id,r.role,r."customRoleId",cr.slug,
 m.status,m."isActive",m."inviteEmail",m."lastLoginAuthMethod",m."lastLoginTime",
 u.username,u.email,u."firstName",u."lastName",u."isEmailVerified",k."publicKey"
 FROM memberships m JOIN users u ON u.id=m."actorUserId"
 JOIN membership_roles r ON r."membershipId"=m.id
 LEFT JOIN roles cr ON cr.id=r."customRoleId"
 LEFT JOIN user_encryption_keys k ON k."userId"=u.id
 WHERE m.id=@id AND m.scope='organization' AND NOT u."isGhost" ORDER BY r."createdAt",r.id LIMIT 1`,
		pgx.NamedArgs{"id": id}).Scan(&m.ID, &m.OrgID, &m.UserID, &m.Role, &m.RoleID, &m.CustomRoleSlug,
		&m.Status, &m.Active, &m.InviteEmail, &m.LastLoginMethod, &m.LastLoginTime, &m.Username, &m.Email,
		&m.FirstName, &m.LastName, &m.EmailVerified, &m.PublicKey)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find org membership by id").WithErr(err)
	}
	rows, err := db.Query(ctx, `SELECT id,key,value FROM identity_metadata WHERE "orgId"=@org AND "userId"=@user ORDER BY id`, pgx.NamedArgs{"org": m.OrgID, "user": m.UserID})
	if err != nil {
		return nil, errutil.DatabaseErr("Find org membership metadata").WithErr(err)
	}
	m.Metadata, err = pgx.CollectRows(rows, pgx.RowToStructByPos[models.Metadata])
	if err != nil {
		return nil, errutil.DatabaseErr("Find org membership metadata").WithErr(err)
	}
	return &m, nil
}

func (s *postgres) FindGroupLink(ctx context.Context, org, group uuid.UUID) (*ac.Membership, error) {
	links, err := access.NewMembershipsPostgres(s.conn).FindByActors(ctx, ac.OrgScope(org), []ac.Actor{{Kind: ac.ActorGroup, ID: group}}, pgtx.Primary)
	if err != nil || len(links) == 0 {
		return nil, err
	}
	return links[0], nil
}

func (s *postgres) LockGroup(ctx context.Context, group uuid.UUID) error {
	_, err := access.NewGroupsPostgres(s.conn).FindByIDForUpdate(ctx, group)
	return err
}

func (s *postgres) ListApproverPolicies(ctx context.Context, org, group uuid.UUID) ([]string, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT p.name FROM approval_policies p
 JOIN (SELECT DISTINCT st."policyId" FROM approval_policy_steps st
 JOIN approval_policy_step_approvers a ON a."policyStepId"=st.id
 WHERE a."groupId"=@group) refs ON refs."policyId"=p.id
 WHERE p."organizationId"=@org AND p.type='secret-access' ORDER BY p.name,p.id`, pgx.NamedArgs{"org": org, "group": group})
	if err != nil {
		return nil, errutil.DatabaseErr("List group approval policies").WithErr(err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("List group approval policies").WithErr(err)
	}
	return names, nil
}

func (s *postgres) NeedsLegacyCleanup(ctx context.Context, org, group uuid.UUID) (bool, error) {
	var needed bool
	err := s.conn.Writer().QueryRow(ctx, `SELECT EXISTS (SELECT FROM memberships WHERE "scopeOrgId"=@org AND "actorGroupId"=@group AND scope<>'organization')
 OR EXISTS (SELECT FROM user_group_membership WHERE "groupId"=@group)
 OR EXISTS (SELECT FROM identity_group_membership WHERE "groupId"=@group)
 OR EXISTS (SELECT FROM alert_channel_recipients WHERE "principalType"='group' AND "principalId"=@group::uuid::text)`,
		pgx.NamedArgs{"org": org, "group": group}).Scan(&needed)
	if err != nil {
		return false, errutil.DatabaseErr("Check group unlink dependencies").WithErr(err)
	}
	return needed, nil
}

func (s *postgres) DeleteGroupLink(ctx context.Context, org, group, id uuid.UUID, updated time.Time) (*models.GroupLink, error) {
	var link models.GroupLink
	err := s.conn.Writer().QueryRow(ctx, `DELETE FROM memberships WHERE id=@id AND "scopeOrgId"=@org
 AND "actorGroupId"=@group AND scope='organization' AND "updatedAt"=@updated
 RETURNING id,"actorGroupId","scopeOrgId","createdAt","updatedAt"`, pgx.NamedArgs{"id": id, "org": org, "group": group, "updated": updated}).
		Scan(&link.ID, &link.GroupID, &link.OrgID, &link.CreatedAt, &link.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Delete organization group link").WithErr(err)
	}
	return &link, nil
}
