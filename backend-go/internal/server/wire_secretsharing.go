package server

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	instanceconfigservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	sharinghandler "github.com/infisical/api/internal/domain/secretsmanager/secretsharing/handler"
	sharingmodels "github.com/infisical/api/internal/domain/secretsmanager/secretsharing/models"
	sharingservice "github.com/infisical/api/internal/domain/secretsmanager/secretsharing/service"
	sharingstore "github.com/infisical/api/internal/domain/secretsmanager/secretsharing/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const secretSharingServiceName = "secretSharing"

func init() {
	var handler *sharinghandler.Handler
	RegisterDomain(Domain{
		Name: secretSharingServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			st := sharingstore.NewPostgres(pgtx.PoolConn(w.Infra.DB))
			svc := sharingservice.New(ctx, w.Logger, &sharingservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) sharingservice.Stores {
					return sharingservice.Stores{Secrets: sharingstore.NewPostgres(c)}
				}),
				Secrets:    st,
				Assets:     st,
				OrgAccess:  sharingOrgAccess{w},
				Orgs:       sharingOrgs{w.Infra.DB},
				Principals: sharingPrincipals{w.Infra.DB},
				Plans:      sharingPlans{w},
				Cipher:     w.Services.Platform.KMS,
				Notifier:   sharingNotifier{w},
				Instance:   sharingInstance{w},
				SaltRounds: w.Infra.Config.SaltRounds,
				SiteURL:    w.Infra.Config.SiteURL,
			})
			Provide(w, secretSharingServiceName, svc)
			handler = sharinghandler.New(svc, w.Services.Platform.AuditLog, sharingTelemetry{w},
				w.Services.Platform.ApiAuthenticator.OptionalAuth)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/secret-sharing/shared", handler.Register)
		},
	})
}

type sharingOrgAccess struct{ w *Wiring }

func (a sharingOrgAccess) AssertMember(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) error {
	_, err := Resolve[*orgpermission.Service](a.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeAny)
	return err
}

func (a sharingOrgAccess) AssertManageSettings(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) error {
	permission, err := Resolve[*orgpermission.Service](a.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeParentOrganization)
	if err != nil {
		return err
	}
	return permission.Assert(orgpermission.SecretShareActionManageSettings, orgpermission.SubjectSecretShare, nil)
}

// TODO(port): organizations. Reads the org tables directly until the organization service exposes these.
type sharingOrgs struct{ db pg.DB }

func (o sharingOrgs) Policy(ctx context.Context, orgID uuid.UUID) (*sharingmodels.OrgPolicy, error) {
	var p sharingmodels.OrgPolicy
	var allowOutside *bool
	var brand []byte
	err := o.db.Replica().QueryRow(ctx, `SELECT id, "allowSecretSharingOutsideOrganization", "maxSharedSecretLifetime",
		"maxSharedSecretViewLimit", "secretShareBrandConfig" FROM organizations
		WHERE id = (SELECT COALESCE("rootOrgId", id) FROM organizations WHERE id = @org)`,
		pgx.NamedArgs{"org": orgID}).Scan(&p.RootOrgID, &allowOutside, &p.MaxLifetimeSeconds, &p.MaxViewLimit, &brand)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent org
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find organization").WithErrf("secretsharing.Policy(%s): %w", orgID, err)
	}
	p.AllowOutsideOrg = allowOutside != nil && *allowOutside
	if len(brand) > 0 && string(brand) != "null" {
		var cfg struct {
			PrimaryColor   *string `json:"primaryColor"`
			SecondaryColor *string `json:"secondaryColor"`
		}
		if err := json.Unmarshal(brand, &cfg); err == nil {
			p.HasBrandConfig, p.BrandPrimaryColor, p.BrandSecondaryColor = true, cfg.PrimaryColor, cfg.SecondaryColor
		}
	}
	return &p, nil
}

func (o sharingOrgs) OrgName(ctx context.Context, orgID uuid.UUID) (string, error) {
	var name string
	err := o.db.Replica().QueryRow(ctx, `SELECT name FROM organizations WHERE id = @org`, pgx.NamedArgs{"org": orgID}).Scan(&name)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.DatabaseErr("Failed to find organization").WithErrf("secretsharing.OrgName(%s): %w", orgID, err)
	}
	return name, nil
}

func (o sharingOrgs) MemberEmails(ctx context.Context, orgID uuid.UUID) (map[string]bool, error) {
	rows, err := o.db.Replica().Query(ctx, `SELECT DISTINCT u.email FROM memberships m
		JOIN users u ON u.id = m."actorUserId"
		JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m."scopeOrgId" = @org AND m.scope = 'organization' AND u."isGhost" = false AND u.email IS NOT NULL`,
		pgx.NamedArgs{"org": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find organization members").WithErrf("secretsharing.MemberEmails: %w", err)
	}
	emails, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find organization members").WithErrf("secretsharing.MemberEmails: %w", err)
	}
	out := make(map[string]bool, len(emails))
	for _, e := range emails {
		out[e] = true
	}
	return out, nil
}

// HasActiveMembership ports findEffectiveOrgMembership for an accepted status: a direct membership first,
// else one held through a user group.
func (o sharingOrgs) HasActiveMembership(ctx context.Context, actor auth.ActorType, actorID, orgID uuid.UUID) (bool, error) {
	column := `"actorUserId"`
	if actor == auth.ActorTypeIdentity {
		column = `"actorIdentityId"`
	}
	var active bool
	err := o.db.Replica().QueryRow(ctx, `
		SELECT COALESCE(m."isActive", true) FROM memberships m
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @org AND (m.status = 'accepted' OR m.status IS NULL)
		  AND (m.`+column+` = @actor OR (@isUser AND m."actorGroupId" IN
		       (SELECT "groupId" FROM user_group_membership WHERE "userId" = @actor)))
		ORDER BY (m.`+column+` = @actor) DESC NULLS LAST LIMIT 1`,
		pgx.NamedArgs{"org": orgID, "actor": actorID, "isUser": actor == auth.ActorTypeUser}).Scan(&active)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errutil.DatabaseErr("Find effective org membership").WithErrf("secretsharing.HasActiveMembership: %w", err)
	}
	return active, nil
}

// TODO(port): users, identities.
type sharingPrincipals struct{ db pg.DB }

func (p sharingPrincipals) User(ctx context.Context, userID uuid.UUID) (*sharingservice.User, error) {
	var u sharingservice.User
	var email *string
	err := p.db.Replica().QueryRow(ctx, `SELECT username, email FROM users WHERE id = @id`, pgx.NamedArgs{"id": userID}).Scan(&u.Username, &email)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find user").WithErrf("secretsharing.User(%s): %w", userID, err)
	}
	if email != nil {
		u.Email = *email
	}
	return &u, nil
}

func (p sharingPrincipals) IdentityName(ctx context.Context, identityID uuid.UUID) (*string, error) {
	var name string
	err := p.db.Replica().QueryRow(ctx, `SELECT name FROM identities WHERE id = @id`, pgx.NamedArgs{"id": identityID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find identity").WithErrf("secretsharing.IdentityName(%s): %w", identityID, err)
	}
	return &name, nil
}

type sharingPlans struct{ w *Wiring }

func (p sharingPlans) HasBranding(ctx context.Context, orgID uuid.UUID) (bool, error) {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID.String()).Has(licensemodels.FeatureSecretShareExternalBranding), nil
}

type sharingInstance struct{ w *Wiring }

func (i sharingInstance) PublicSharingDisabled(ctx context.Context) (bool, error) {
	env, err := Resolve[*instanceconfigservice.Service](i.w, InstanceConfigServiceName).GetOverridableEnv(ctx)
	if err != nil {
		return false, err
	}
	return env.DisablePublicSecretSharing, nil
}

type sharingNotifier struct{ w *Wiring }

func (n sharingNotifier) NotifyShared(ctx context.Context, notice sharingservice.ShareNotice) error {
	_, err := Resolve[mail.Mailer](n.w, Mailer).SendMail(ctx, mail.Message{
		Template: mail.TemplateSecretRequestCompleted, SubjectLine: "A secret has been shared with you",
		Recipients: []string{notice.Recipient},
		Substitutions: map[string]any{
			"name": notice.Name, "senderUsername": notice.SenderUsername, "secretRequestUrl": notice.URL,
			"isPasswordProtected": notice.IsPasswordProtected,
		},
	})
	return err
}

type sharingTelemetry struct{ w *Wiring }

func (t sharingTelemetry) Record(ctx context.Context, e sharinghandler.TelemetryEvent) {
	event := telemetryservice.Event{Name: e.Name, Properties: e.Properties, DistinctID: e.AnonymousID, Anonymous: e.Actor == nil}
	if e.Actor != nil {
		event.DistinctID = telemetryservice.DistinctID(e.Actor)
		if e.Actor.Actor == auth.ActorTypeUser && e.Actor.Username != "" {
			event.DistinctID = e.Actor.Username
		}
	}
	if e.OrgID != nil {
		event.OrganizationID = e.OrgID.String()
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, event)
}
