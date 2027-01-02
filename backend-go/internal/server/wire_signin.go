package server

import (
	"context"
	mfaservice "github.com/infisical/api/internal/domain/platform/mfa/service"
	"time"

	"github.com/jackc/pgx/v5"

	inappservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	instanceconfigservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	signinclients "github.com/infisical/api/internal/domain/platform/signin/clients"
	signinhandler "github.com/infisical/api/internal/domain/platform/signin/handler"
	signinservice "github.com/infisical/api/internal/domain/platform/signin/service"
	useraccountstore "github.com/infisical/api/internal/domain/platform/useraccount/store"
	usersessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const SignInServiceName = "platform/signin"

const captchaTimeout = 10 * time.Second

func init() {
	RegisterDomain(Domain{
		Name: SignInServiceName,
		// The service is built here rather than in Build because it needs the session and instance
		// configuration services, which can only be resolved once every Build has run.
		Mount: func(w *Wiring) {
			cfg := w.Infra.Config
			svc := signinservice.New(context.Background(), w.Logger, &signinservice.Deps{
				Users:          useraccountstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Sessions:       Resolve[*usersessionservice.Service](w, UserSessionServiceName),
				Orgs:           signInOrgs{db: w.Infra.DB},
				InstanceConfig: Resolve[*instanceconfigservice.Service](w, InstanceConfigServiceName),
				Selection: signinservice.SelectionDeps{
					Users:    useraccountstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
					Orgs:     newSelectionOrgs(w.Infra.DB, w.Services.Platform.ApiAuthenticator),
					Sessions: Resolve[*usersessionservice.Service](w, UserSessionServiceName),
					Notices: signInNotices{
						db: w.Infra.DB, logger: w.Logger, siteURL: cfg.SiteURL,
						mailer:        Resolve[mail.Mailer](w, Mailer),
						notifications: Resolve[*inappservice.Service](w, InAppNotificationsService),
					},
					Audits: selectionAudits{audit: w.Services.Platform.AuditLog, logger: w.Logger},
					// wire_mfa.go mounts (and provides the MFA service) before this file: Mount runs in file order.
					Mfa: Resolve[*mfaservice.Service](w, MfaServiceName),
				},
				Captcha: &signinservice.Captcha{
					Verifier: signinclients.NewHCaptcha(URLEgressPolicy(cfg, false).HTTPClient(captchaTimeout), cfg.CaptchaSecret),
					Secret:   cfg.CaptchaSecret,
					SiteKey:  cfg.CaptchaSiteKey,
				},
			})
			handler := signinhandler.New(svc, signinhandler.Cookies{
				Secure: cfg.HTTPSEnabled, IsCloud: cfg.IsCloud, SiteURL: cfg.SiteURL,
			})
			w.Router.Route("/api/v3/auth", handler.Register)
		},
	})
}

// TODO(port): organizations. Until its service is on the base branch, whether a user administers
// an organization is read from the membership tables directly.
type signInOrgs struct{ db pg.DB }

func (o signInOrgs) IsAdminOfAnyOrg(ctx context.Context, userID string) (bool, error) {
	var isAdmin bool
	err := o.db.Replica().QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM memberships m
			JOIN membership_roles r ON r."membershipId" = m.id
			WHERE m."actorUserId" = @userId AND m.scope = 'organization' AND r.role = 'admin'
		)`, pgx.NamedArgs{"userId": userID}).Scan(&isAdmin)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load organization memberships").WithErrf("signInOrgs.IsAdminOfAnyOrg: %w", err)
	}
	return isAdmin, nil
}
