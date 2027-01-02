package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type ProjectWrites interface {
	FindGroupNamesakes(ctx context.Context, orgID uuid.UUID, name string) ([]uuid.UUID, error)
	FindGroupDetails(ctx context.Context, groupID uuid.UUID) (*models.OrgGroup, error)
	FindProjectScope(ctx context.Context, projectID string) (*models.ProjectScope, error)
	FindGroupProjectMember(ctx context.Context, scope access.Scope, groupID uuid.UUID) (*access.Membership, error)
	LockProjectGroupWrites(ctx context.Context, projectID string) error
	CountProjectGroups(ctx context.Context, projectID string) (int, error)
	CountOtherProjectAdmins(ctx context.Context, scope access.Scope, membershipID uuid.UUID, now time.Time) (int, error)
	InsertGroupProjectMember(ctx context.Context, member *access.Membership) error
	UpdateGroupProjectMember(ctx context.Context, member *access.Membership) (*access.Membership, error)
	RemoveGroupProjectMember(ctx context.Context, member *access.Membership) (bool, error)
}

func (s *postgres) LockProjectGroupWrites(ctx context.Context, projectID string) error {
	return accessstore.NewLocksPostgres(s.conn).LastAdmin(ctx, accessstore.LockScopeProject, projectID)
}

func (s *postgres) FindGroupNamesakes(ctx context.Context, orgID uuid.UUID, name string) ([]uuid.UUID, error) {
	// Name resolution must see recent links before the membership write.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT DISTINCT g.id FROM groups g JOIN memberships m ON m."actorGroupId" = g.id
		WHERE g.name = @name AND m.scope = 'organization' AND m."scopeOrgId" = @orgId
		ORDER BY g.id LIMIT 2`, pgx.NamedArgs{"name": name, "orgId": orgID})
	if err != nil {
		return nil, listErr("FindGroupNamesakes", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, listErr("FindGroupNamesakes", err)
	}
	return ids, nil
}

func (s *postgres) FindGroupDetails(ctx context.Context, groupID uuid.UUID) (*models.OrgGroup, error) {
	g := models.OrgGroup{ID: groupID}
	// A just-deleted group must not be used for membership removal.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT "orgId", name, slug, "createdAt", "updatedAt" FROM groups WHERE id = $1`, groupID).
		Scan(&g.OwnerOrgID, &g.Name, &g.Slug, &g.CreatedAt, &g.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, listErr("FindGroupDetails", err)
	}
	return &g, nil
}

func (s *postgres) FindProjectScope(ctx context.Context, projectID string) (*models.ProjectScope, error) {
	project := models.ProjectScope{ID: projectID}
	// TODO(port): projects — resolve the project policy and scope through the owning unit.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT p."orgId", p.type, o."shouldUseNewPrivilegeSystem" FROM projects p
		JOIN organizations o ON o.id = p."orgId" WHERE p.id = $1`, projectID).
		Scan(&project.OrgID, &project.Type, &project.NewPrivilegeSystem)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, listErr("FindProjectScope", err)
	}
	return &project, nil
}

func (s *postgres) FindGroupProjectMember(ctx context.Context, scope access.Scope, groupID uuid.UUID) (*access.Membership, error) {
	rows, err := accessstore.NewMembershipsPostgres(s.conn).FindByActors(ctx, scope, []access.Actor{{Kind: access.ActorGroup, ID: groupID}}, pgtx.Primary)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

func (s *postgres) CountProjectGroups(ctx context.Context, projectID string) (int, error) {
	var count int
	if err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT count(*) FROM memberships WHERE scope = 'project' AND "scopeProjectId" = $1 AND "actorGroupId" IS NOT NULL`, projectID).Scan(&count); err != nil {
		return 0, listErr("CountProjectGroups", err)
	}
	return count, nil
}

func (s *postgres) CountOtherProjectAdmins(ctx context.Context, scope access.Scope, membershipID uuid.UUID, now time.Time) (int, error) {
	return accessstore.NewMembershipsPostgres(s.conn).CountLiveRoleHolders(ctx, accessstore.RoleHolderCount{
		Scope: scope, Role: "admin", ExcludeMembershipIDs: []uuid.UUID{membershipID},
		Holders: accessstore.RoleHolderRule{CountsUnexpiredTemporary: true},
	}, now, pgtx.Primary)
}

func (s *postgres) InsertGroupProjectMember(ctx context.Context, member *access.Membership) error {
	return accessstore.NewMembershipsPostgres(s.conn).Insert(ctx, member)
}

func (s *postgres) UpdateGroupProjectMember(ctx context.Context, member *access.Membership) (*access.Membership, error) {
	return accessstore.NewMembershipsPostgres(s.conn).Save(ctx, member)
}

func (s *postgres) RemoveGroupProjectMember(ctx context.Context, member *access.Membership) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM memberships WHERE id = $1 AND scope = 'project' AND "actorGroupId" = $2`, member.ID(), member.Actor().ID)
	if err != nil {
		return false, listErr("RemoveGroupProjectMember", err)
	}
	return tag.RowsAffected() > 0, nil
}
