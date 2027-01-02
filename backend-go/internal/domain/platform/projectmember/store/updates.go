package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Updates interface {
	FindProject(ctx context.Context, projectID string) (*models.Project, error)
	FindUser(ctx context.Context, userID uuid.UUID) (*models.User, error)
	FindDirectMembership(ctx context.Context, scope access.Scope, userID uuid.UUID) (*access.Membership, error)
	LockProjectAdmin(ctx context.Context, projectID string) error
	CountAdminHolders(ctx context.Context, scope access.Scope, exclude []uuid.UUID, now time.Time) (int, error)
	SaveMembership(ctx context.Context, membership *access.Membership) (*access.Membership, error)
}

func (s *postgres) FindProject(ctx context.Context, projectID string) (*models.Project, error) {
	out := models.Project{ID: projectID}
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT p."orgId", p.type, p.version, o."shouldUseNewPrivilegeSystem", p.name, p."defaultMembershipRole", r.slug
		FROM projects p JOIN organizations o ON o.id = p."orgId"
		LEFT JOIN roles r ON r."projectId" = p.id AND r.id::text = p."defaultMembershipRole"
		WHERE p.id = @projectId`, pgx.NamedArgs{"projectId": projectID}).
		Scan(&out.OrgID, &out.Type, &out.Version, &out.NewPrivilegeSystem, &out.Name, &out.DefaultRole, &out.DefaultCustomRole)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // Store lookups treat absence as a result.
	}
	if err != nil {
		return nil, queryErr("FindProject", err)
	}
	return &out, nil
}

func (s *postgres) FindUser(ctx context.Context, userID uuid.UUID) (*models.User, error) {
	user := models.User{ID: userID}
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT username, email, "firstName", "lastName" FROM users WHERE id = @userId`,
		pgx.NamedArgs{"userId": userID}).Scan(&user.Username, &user.Email, &user.FirstName, &user.LastName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // Store lookups treat absence as a result.
	}
	if err != nil {
		return nil, queryErr("FindUser", err)
	}
	return &user, nil
}

func (s *postgres) FindDirectMembership(ctx context.Context, scope access.Scope, userID uuid.UUID) (*access.Membership, error) {
	// Update authorization and its transactional recheck must read current roles.
	found, err := accessstore.NewMembershipsPostgres(s.conn).FindByActors(ctx, scope, []access.Actor{{Kind: access.ActorUser, ID: userID}}, pgtx.Primary)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (s *postgres) LockProjectAdmin(ctx context.Context, projectID string) error {
	return accessstore.NewLocksPostgres(s.conn).LastAdmin(ctx, accessstore.LockScopeProject, projectID)
}

func (s *postgres) CountAdminHolders(ctx context.Context, scope access.Scope, exclude []uuid.UUID, now time.Time) (int, error) {
	// Only current holders may satisfy the guard, including an unexpired temporary admin.
	return accessstore.NewMembershipsPostgres(s.conn).CountLiveRoleHolders(ctx, accessstore.RoleHolderCount{
		Scope: scope, Role: "admin", Holders: accessstore.RoleHolderRule{CountsUnexpiredTemporary: true}, ExcludeMembershipIDs: exclude,
	}, now, pgtx.Primary)
}

func (s *postgres) SaveMembership(ctx context.Context, membership *access.Membership) (*access.Membership, error) {
	return accessstore.NewMembershipsPostgres(s.conn).Save(ctx, membership)
}
