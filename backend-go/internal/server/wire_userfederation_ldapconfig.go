package server

import (
	"context"
	"net"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	ldapdirectory "github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/directory"
	ldaphandler "github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/handler"
	ldapservice "github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/service"
	ldapstore "github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/store"
	ssoservice "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// LdapConfig is the name other domains Resolve for an org's LDAP sign-in config (*ldapservice.Service).
const LdapConfig = "platform/userfederation/ldapconfig"

func init() {
	var handler *ldaphandler.Handler
	RegisterDomain(Domain{
		Name: LdapConfig,
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			urls := savedURLCheck{
				skip:          cfg.IsDevelopmentMode,
				allowInternal: cfg.AllowInternalIPConnections,
				resolver:      net.DefaultResolver,
			}
			svc := ldapservice.New(ctx, w.Logger, &ldapservice.Deps{
				Store:         ldapstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Runner:        pgtx.NewRunner(w.Infra.DB, ldapstore.NewPostgres),
				Permission:    ldapConfigPermission{ssoOrgPermission{w.Services.Platform.Permission}},
				License:       scimTokenLicense{w},
				Organizations: ldapConfigOrganizations{ssoConfigOrganizations{w.Infra.DB}},
				Methods:       activeSsoMethods{w.Infra.DB},
				Enforcement:   lazySsoEnforcement{w},
				Cipher:        githubOrgSyncCipher{w},
				Directory:     ldapdirectory.New(w.Logger, HostEgressPolicy(cfg, false), urls, cfg.IsCloud),
				Groups:        ldapOrgGroups{w.Infra.DB},
			})
			Provide(w, LdapConfig, svc)
			handler = ldaphandler.New(svc, w.Services.Platform.AuditLog, githubOrgSyncTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/sso/ldap", func(r *route.Router) {
				handler.Register(r, false)
				ssoSignInHandler.RegisterLDAP(r, false)
			})
			w.Router.Route("/api/v1/ldap", func(r *route.Router) {
				handler.Register(r, true)
				ssoSignInHandler.RegisterLDAP(r, true)
			})
		},
	})
}

type ldapConfigPermission struct{ org ssoOrgPermission }

func (p ldapConfigPermission) AssertLdap(ctx context.Context, actor *auth.Identity, action ldapservice.Action) error {
	return p.org.AssertRootOrg(ctx, actor, actor.OrgID, ssoservice.Access(string(action)+" ldap"))
}

func (p ldapConfigPermission) AssertSsoEdit(ctx context.Context, actor *auth.Identity) error {
	return p.org.AssertRootOrg(ctx, actor, actor.OrgID, ssoservice.Access("edit sso"))
}

type ldapConfigOrganizations struct{ ssoConfigOrganizations }

func (o ldapConfigOrganizations) FindOrg(ctx context.Context, orgID uuid.UUID) (*ldapservice.Org, error) {
	org, err := o.ssoConfigOrganizations.FindOrg(ctx, orgID)
	if err != nil || org == nil {
		return nil, err
	}
	return &ldapservice.Org{Name: org.Name, Settings: org.Settings}, nil
}

// ldapOrgGroups reads an org's groups from their table.
// TODO(port): groups — ask the group service once it is on the base branch.
type ldapOrgGroups struct{ db pg.DB }

func (g ldapOrgGroups) ListOwnedByOrg(ctx context.Context, orgID uuid.UUID) ([]ldapservice.Group, error) {
	return g.query(ctx, `SELECT id, name, slug FROM groups WHERE "orgId" = @orgId ORDER BY name`, pgx.NamedArgs{"orgId": orgID})
}

func (g ldapOrgGroups) FindByIDs(ctx context.Context, ids []uuid.UUID) ([]ldapservice.Group, error) {
	return g.query(ctx, `SELECT id, name, slug FROM groups WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": ids})
}

func (g ldapOrgGroups) query(ctx context.Context, sql string, args pgx.NamedArgs) ([]ldapservice.Group, error) {
	rows, err := g.db.Replica().Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load groups").WithErr(err)
	}
	groups, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ldapservice.Group, error) {
		var group ldapservice.Group
		err := row.Scan(&group.ID, &group.Name, &group.Slug)
		return group, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load groups").WithErr(err)
	}
	return groups, nil
}
