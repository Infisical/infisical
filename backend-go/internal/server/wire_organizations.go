package server

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	organizationshandler "github.com/infisical/api/internal/domain/platform/organizations/handler"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	organizationsservice "github.com/infisical/api/internal/domain/platform/organizations/service"
	organizationsstore "github.com/infisical/api/internal/domain/platform/organizations/store"
	"github.com/infisical/api/internal/platform/audit/auditwire"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OrganizationsServiceName is the name other domains Resolve the organizations service under.
const OrganizationsServiceName = "platform/organizations"

func init() {
	var handler *organizationshandler.Handler
	RegisterDomain(Domain{
		Name: OrganizationsServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := organizationsservice.New(ctx, w.Logger, &organizationsservice.Deps{
				Store:                      organizationsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission:                 organizationPermission{w},
				Memberships:                orgMembershipsReaching{db: w.Infra.DB},
				Tx:                         pgtx.NewRunner(w.Infra.DB, organizationsstore.NewPostgres),
				DefaultUserTokenExpiration: w.Infra.Config.JWTRefreshLifetime,
			})
			Provide(w, OrganizationsServiceName, svc)
			handler = organizationshandler.New(organizationshandler.Deps{
				Service:    svc,
				SsoMethods: orgSsoMethods{db: w.Infra.DB},
				Projects:   orgPamProjects{db: w.Infra.DB},
				// The settings cache lives in Redis, so this instance drops what the recorder's instance reads.
				AuditLogSettings: auditwire.NewRecording(w.Logger, &auditwire.Infra{
					DB: w.Infra.DB, Redis: w.Infra.Redis, KeyStore: w.Infra.KeyStore,
					Queue: w.Infra.Queue, License: w.Infra.License, Config: w.Infra.Config,
				}),
			})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/organization", handler.Register)
			w.Router.Route("/api/v2/organizations", handler.RegisterV2)
			w.Router.Route("/api/v2/users", handler.RegisterUsers)
		},
	})
}

type organizationPermission struct{ w *Wiring }

func (p organizationPermission) GetOrgPermission(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error) {
	return Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, orgID, scope)
}

// TODO(port): access-control. Replace with its membership service's listOrgMembershipsReaching.
type orgMembershipsReaching struct{ db pg.DB }

func (m orgMembershipsReaching) ListOrgMembershipsReaching(ctx context.Context, actor accesscontrol.Actor) ([]organizationsservice.Membership, error) {
	failed := func(err error) error {
		return errutil.DatabaseErr("Failed to list organization memberships").WithErrf("orgMembershipsReaching(actorId=%s): %w", actor.ID, err)
	}
	rows, err := m.db.Replica().Query(ctx, `
		SELECT m.id, m."scopeOrgId", m."actorGroupId", m.status, m."isActive", m."createdAt",
			COALESCE((SELECT array_agg(r.role ORDER BY r.id) FROM membership_roles r WHERE r."membershipId" = m.id), '{}')
		FROM memberships m
		WHERE m.scope = 'organization'
			AND ((@kind = 'user' AND (m."actorUserId" = @actorId OR m."actorGroupId" IN
				(SELECT g."groupId" FROM user_group_membership g WHERE g."userId" = @actorId)))
			OR (@kind = 'identity' AND (m."actorIdentityId" = @actorId OR m."actorGroupId" IN
				(SELECT g."groupId" FROM identity_group_membership g WHERE g."identityId" = @actorId))))`,
		pgx.NamedArgs{"actorId": actor.ID, "kind": string(actor.Kind)})
	if err != nil {
		return nil, failed(err)
	}
	defer rows.Close()
	memberships := []organizationsservice.Membership{}
	for rows.Next() {
		var id uuid.UUID
		var membership organizationsservice.Membership
		var createdAt time.Time
		if err := rows.Scan(&id, &membership.OrgID, &membership.ViaGroupID, &membership.Status, &membership.IsActive, &createdAt, &membership.Roles); err != nil {
			return nil, failed(err)
		}
		membership.CreatedAt = createdAt
		memberships = append(memberships, membership)
	}
	if err := rows.Err(); err != nil {
		return nil, failed(err)
	}
	return memberships, nil
}

// TODO(port): user-federation. Replace with its SSO method service's findOrgAuthMethods.
type orgSsoMethods struct{ db pg.DB }

func (s orgSsoMethods) FindOrgAuthMethods(ctx context.Context, orgIDs []uuid.UUID) (map[uuid.UUID]string, error) {
	methods := map[uuid.UUID]string{}
	if len(orgIDs) == 0 {
		return methods, nil
	}
	// An organization with more than one active config reports the first of saml, oidc, ldap.
	rows, err := s.db.Replica().Query(ctx, `
		SELECT DISTINCT ON ("orgId") "orgId", method FROM (
			SELECT "orgId", 'saml' AS method, 1 AS precedence FROM saml_configs WHERE "isActive" AND "orgId" = ANY(@orgIds)
			UNION ALL
			SELECT "orgId", 'oidc', 2 FROM oidc_configs WHERE "isActive" AND "orgId" = ANY(@orgIds)
			UNION ALL
			SELECT "orgId", 'ldap', 3 FROM ldap_configs WHERE "isActive" AND "orgId" = ANY(@orgIds)
		) active ORDER BY "orgId", precedence`,
		pgx.NamedArgs{"orgIds": orgIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load SSO methods").WithErrf("orgSsoMethods: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var orgID uuid.UUID
		var method string
		if err := rows.Scan(&orgID, &method); err != nil {
			return nil, errutil.DatabaseErr("Failed to load SSO methods").WithErrf("orgSsoMethods: %w", err)
		}
		methods[orgID] = method
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load SSO methods").WithErrf("orgSsoMethods: %w", err)
	}
	return methods, nil
}

// TODO(port): projects. Replace with its projects service's findNewestProjectId.
type orgPamProjects struct{ db pg.DB }

func (p orgPamProjects) FindNewestPamProjectID(ctx context.Context, orgID uuid.UUID) (*string, error) {
	rows, err := p.db.Replica().Query(ctx,
		`SELECT id::text FROM projects WHERE "orgId" = @orgId AND type = 'pam' ORDER BY "createdAt" DESC LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project").WithErrf("orgPamProjects(orgId=%s): %w", orgID, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project").WithErrf("orgPamProjects(orgId=%s): %w", orgID, err)
	}
	if len(ids) == 0 {
		return nil, nil //nolint:nilnil // an organization without a PAM project is not an error
	}
	return &ids[0], nil
}
