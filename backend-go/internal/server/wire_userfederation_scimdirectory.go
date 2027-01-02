package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	scimhandler "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/handler"
	scimservice "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	scimstore "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/store"
	scimtokenmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	scimtokenservice "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ScimDirectory is the SCIM 2.0 protocol an org's identity provider calls (*scimservice.Service).
const ScimDirectory = "platform/userfederation/scimdirectory"

func init() {
	var handler *scimhandler.Handler
	RegisterDomain(Domain{
		Name: ScimDirectory,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := scimservice.New(ctx, w.Logger, &scimservice.Deps{
				Store:         scimstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Organizations: scimOrganizations{db: w.Infra.DB, methods: activeSsoMethods{w.Infra.DB}},
				Events:        lazyScimEvents{w},
				License:       ssoConfigLicense{w},
				Groups:        scimGroupWriter{db: w.Infra.DB},
				Users:         scimUserWriter{db: w.Infra.DB},
				Provisioner:   scimProvisioner{db: w.Infra.DB},
				Remover:       scimMemberRemover{w: w},
				Usage:         scimUsage{w},
				Mailer:        scimTokenMailer{w},
				SiteURL:       w.Infra.Config.SiteURL,
			})
			Provide(w, ScimDirectory, svc)
			handler = scimhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/scim", func(r *route.Router) { handler.Register(r) })
		},
	})
}

// scimUsage resolves the license metering per call: domain build order is undefined.
type scimUsage struct{ w *Wiring }

func (u scimUsage) SyncSeats(ctx context.Context, orgID string) {
	Resolve[*licenseservice.Metering](u.w, licenseMeteringName).SyncSeats(ctx, orgID)
}

func (u scimUsage) Emit(ctx context.Context, orgID string, meter licensemodels.Meter) {
	Resolve[*licenseservice.Metering](u.w, licenseMeteringName).Emit(ctx, orgID, meter)
}

// lazyScimEvents resolves the SCIM token service per call: domain build order is undefined.
type lazyScimEvents struct{ w *Wiring }

func (l lazyScimEvents) RecordEvent(ctx context.Context, orgID uuid.UUID, eventType scimtokenmodels.EventType, payload map[string]any) error {
	return Resolve[*scimtokenservice.Service](l.w, ScimTokens).RecordEvent(ctx, orgID, eventType, payload)
}

// scimOrganizations reads the org row's SCIM facts.
// TODO(port): organizations — ask the organizations service once it is on the base branch.
type scimOrganizations struct {
	db      pg.DB
	methods activeSsoMethods
}

func (o scimOrganizations) FindScimOrg(ctx context.Context, orgID uuid.UUID) (*scimservice.Org, error) {
	var org scimservice.Org
	err := o.db.Replica().QueryRow(ctx,
		`SELECT "rootOrgId" IS NULL, COALESCE("rootOrgId", id), COALESCE("scimEnabled", false), COALESCE("authEnforced", false), name, slug
		FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&org.IsRoot, &org.RootOrgID, &org.ScimEnabled, &org.AuthEnforced, &org.Name, &org.Slug)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErr(err)
	}
	methods, err := o.methods.ListActiveMethods(ctx, orgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	// An org's method is saml, then oidc, then ldap, whichever is active first in that order.
	org.UsesOIDC = len(methods) > 0 && methods[0].Method == ssomodels.ProviderOIDC
	for _, method := range methods {
		if method.Method == ssomodels.ProviderSAML {
			org.UsesOIDC = false
		}
		if method.Method == ssomodels.ProviderSAML || method.Method == ssomodels.ProviderOIDC {
			org.SignsInWithSAMLOrOIDC = true
		}
	}
	return &org, nil
}
