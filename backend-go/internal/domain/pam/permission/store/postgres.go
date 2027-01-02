package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// heldBy matches memberships the actor holds directly or through one of its groups.
func heldBy(actor models.Actor) (string, error) {
	switch actor.Kind {
	case models.ActorUser:
		return `(m."actorUserId" = @actorId OR (m."actorGroupId" IS NOT NULL AND m."actorGroupId" IN
			(SELECT gm."groupId" FROM user_group_membership gm WHERE gm."userId" = @actorId)))`, nil
	case models.ActorIdentity:
		return `(m."actorIdentityId" = @actorId OR (m."actorGroupId" IS NOT NULL AND m."actorGroupId" IN
			(SELECT gm."groupId" FROM identity_group_membership gm WHERE gm."identityId" = @actorId)))`, nil
	case models.ActorGroup:
	}
	return "", fmt.Errorf("actor kind %q cannot hold memberships of its own", actor.Kind)
}

const membershipColumns = `m.id, m."actorUserId", m."actorIdentityId", m."actorGroupId", m."isActive",
	COALESCE(m."scopeResourceType", '') AS "scopeResourceType", COALESCE(m."scopeResourceId", '') AS "scopeResourceId",
	COALESCE((SELECT json_agg(json_build_object('slug', mr.role, 'customRoleSlug', COALESCE(pr.slug, ''),
		'isTemporary', mr."isTemporary", 'endsAt', mr."temporaryAccessEndTime") ORDER BY mr."createdAt")
		FROM membership_roles mr LEFT JOIN roles pr ON pr.id = mr."customRoleId"
		WHERE mr."membershipId" = m.id), '[]') AS roles`

type roleRow struct {
	Slug           string     `json:"slug"`
	CustomRoleSlug string     `json:"customRoleSlug"`
	IsTemporary    bool       `json:"isTemporary"`
	EndsAt         *time.Time `json:"endsAt"`
}

type membershipRow struct {
	ID                uuid.UUID  `db:"id"`
	ActorUserID       *uuid.UUID `db:"actorUserId"`
	ActorIdentityID   *uuid.UUID `db:"actorIdentityId"`
	ActorGroupID      *uuid.UUID `db:"actorGroupId"`
	IsActive          bool       `db:"isActive"`
	ScopeResourceType string     `db:"scopeResourceType"`
	ScopeResourceID   string     `db:"scopeResourceId"`
	Roles             []roleRow  `db:"roles"`
}

func (r membershipRow) model() models.Membership {
	roles := make([]models.RoleGrant, len(r.Roles))
	for i, role := range r.Roles {
		roles[i] = models.RoleGrant{Slug: role.Slug, CustomRoleSlug: role.CustomRoleSlug, IsTemporary: role.IsTemporary, EndsAt: role.EndsAt}
	}
	return models.Membership{
		ID: r.ID, ActorUserID: r.ActorUserID, ActorIdentityID: r.ActorIdentityID, ActorGroupID: r.ActorGroupID,
		IsActive: r.IsActive, ResourceType: models.ResourceType(r.ScopeResourceType), ResourceID: r.ScopeResourceID, Roles: roles,
	}
}

func (s *postgres) query(ctx context.Context, op, sql string, args pgx.NamedArgs) ([]models.Membership, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load PAM memberships").WithErrf("%s: %w", op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[membershipRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load PAM memberships").WithErrf("%s: %w", op, err)
	}
	memberships := make([]models.Membership, len(found))
	for i, r := range found {
		memberships[i] = r.model()
	}
	return memberships, nil
}

func (s *postgres) FindProjectAccess(ctx context.Context, orgID uuid.UUID, projectID string, actor models.Actor) (*models.ProjectAccess, error) {
	held, err := heldBy(actor)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load PAM memberships").WithErr(err)
	}
	memberships, err := s.query(ctx, "pampermission.FindProjectAccess", `SELECT `+membershipColumns+` FROM memberships m
		WHERE m.scope = 'project' AND m."scopeOrgId" = @orgId AND m."scopeProjectId" = @projectId AND m."isActive" AND `+held,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "actorId": actor.ID})
	if err != nil || len(memberships) == 0 {
		return nil, err
	}
	access := &models.ProjectAccess{}
	for _, m := range memberships {
		access.Roles = append(access.Roles, m.Roles...)
	}
	return access, nil
}

func (s *postgres) IsOrgMember(ctx context.Context, orgID uuid.UUID, actor models.Actor) (bool, error) {
	held, err := heldBy(actor)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load org membership").WithErr(err)
	}
	var exists bool
	err = s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships m
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive" AND `+held+`)`,
		pgx.NamedArgs{"orgId": orgID, "actorId": actor.ID}).Scan(&exists)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load org membership").WithErrf("pampermission.IsOrgMember: %w", err)
	}
	return exists, nil
}

func (s *postgres) ListResourceMemberships(ctx context.Context, projectID string, actors []models.Actor, resources []models.Resource) ([]models.ActorMembership, error) {
	types, ids := make([]string, len(resources)), make([]string, len(resources))
	for i, r := range resources {
		types[i], ids[i] = string(r.Type), r.ID
	}
	var held []models.ActorMembership
	for _, actor := range actors {
		heldSQL, err := heldBy(actor)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to load PAM memberships").WithErr(err)
		}
		memberships, err := s.query(ctx, "pampermission.ListResourceMemberships", `SELECT `+membershipColumns+` FROM memberships m
			WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId
			AND m."scopeResourceType" IN ('pam-folder', 'pam-account')
			AND (cardinality(@types::text[]) = 0 OR (m."scopeResourceType", m."scopeResourceId") IN
				(SELECT * FROM unnest(@types::text[], @ids::text[])))
			AND `+heldSQL+` ORDER BY m."createdAt"`,
			pgx.NamedArgs{"projectId": projectID, "actorId": actor.ID, "types": types, "ids": ids})
		if err != nil {
			return nil, err
		}
		for _, m := range memberships {
			held = append(held, models.ActorMembership{Actor: actor, Membership: m})
		}
	}
	return held, nil
}
