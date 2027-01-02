package server

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/resourcecleanup"
	ssoservice "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/service"
	scimtokenhandler "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/handler"
	scimtokenservice "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/service"
	scimtokenstore "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ScimTokens is the name other domains Resolve to check a SCIM token or record a SCIM event
// (*scimtokenservice.Service).
const ScimTokens = "platform/userfederation/scimtoken"

func init() {
	var handler *scimtokenhandler.Handler
	RegisterDomain(Domain{
		Name: ScimTokens,
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := scimtokenservice.New(ctx, w.Logger, &scimtokenservice.Deps{
				Tokens:      scimtokenstore.NewTokenStore(conn),
				Events:      scimtokenstore.NewEventStore(conn),
				EventRunner: pgtx.NewRunner(w.Infra.DB, scimtokenstore.NewEventStore),
				Permission:  scimTokenPermission{w.Services.Platform.Permission},
				License:     scimTokenLicense{w},
				Directory:   scimTokenDirectory{w.Infra.DB},
				Mailer:      scimTokenMailer{w},
				AuthSecret:  []byte(w.Infra.Config.AuthSecret),
				SiteURL:     w.Infra.Config.SiteURL,
			})
			Provide(w, ScimTokens, svc)
			Provide(w, "platform/resourcecleanup/scim-tokens", resourcecleanup.ExpiringTokenNotifier(svc))
			handler = scimtokenhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/scim", handler.Register)
		},
	})
}

type scimTokenPermission struct{ permission *permission.Service }

func (p scimTokenPermission) AssertScim(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action scimtokenservice.Action) error {
	return ssoOrgPermission(p).AssertRootOrg(ctx, actor, orgID, ssoservice.Access(string(action)+" scim"))
}

// scimTokenLicense and scimTokenMailer resolve per call: domain build order is undefined.
type scimTokenLicense struct{ w *Wiring }

func (l scimTokenLicense) GetPlan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID.String())
}

func (l scimTokenLicense) GetResourceLimits(ctx context.Context, orgID uuid.UUID) licensemodels.ResourceLimits {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID.String())
}

type scimTokenMailer struct{ w *Wiring }

func (m scimTokenMailer) SendMail(ctx context.Context, message mail.Message) (mail.Result, error) {
	return Resolve[mail.Mailer](m.w, Mailer).SendMail(ctx, message)
}

// scimTokenDirectory reads org names and admins from the primary, as the expiry notice does.
// TODO(port): organizations, access-control, user-accounts — ask organizationsService.listOrgNames,
// membershipService.listUserRoleAssignmentsInOrgs and userService.listUsersByIds once they are ported.
type scimTokenDirectory struct{ db pg.DB }

func (d scimTokenDirectory) ListAdminEmails(ctx context.Context, orgIDs []uuid.UUID) (map[uuid.UUID][]string, error) {
	rows, err := d.db.Primary().Query(ctx, `
		SELECT m."scopeOrgId", u.email
		FROM memberships m
		JOIN membership_roles r ON r."membershipId" = m.id
		JOIN users u ON u.id = m."actorUserId"
		WHERE m.scope = 'organization' AND m."scopeOrgId" = ANY(@orgIds)
		  AND m.status IS NOT NULL AND m.status <> 'invited'
		  AND r.role = 'admin' AND u.email IS NOT NULL`, pgx.NamedArgs{"orgIds": orgIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization admins").WithErr(err)
	}
	defer rows.Close()
	emails := map[uuid.UUID][]string{}
	for rows.Next() {
		var orgID uuid.UUID
		var email string
		if err := rows.Scan(&orgID, &email); err != nil {
			return nil, errutil.DatabaseErr("Failed to list organization admins").WithErr(err)
		}
		emails[orgID] = append(emails[orgID], email)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization admins").WithErr(err)
	}
	return emails, nil
}

func (d scimTokenDirectory) ListOrgNames(ctx context.Context, orgIDs []uuid.UUID) (map[uuid.UUID]string, error) {
	rows, err := d.db.Primary().Query(ctx, `SELECT id, name FROM organizations WHERE id = ANY(@orgIds)`, pgx.NamedArgs{"orgIds": orgIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization names").WithErr(err)
	}
	defer rows.Close()
	names := map[uuid.UUID]string{}
	for rows.Next() {
		var orgID uuid.UUID
		var name string
		if err := rows.Scan(&orgID, &name); err != nil {
			return nil, errutil.DatabaseErr("Failed to list organization names").WithErr(err)
		}
		names[orgID] = name
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization names").WithErr(err)
	}
	return names, nil
}
