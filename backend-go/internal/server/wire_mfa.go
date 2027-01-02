package server

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	mfahandler "github.com/infisical/api/internal/domain/platform/mfa/handler"
	mfamodels "github.com/infisical/api/internal/domain/platform/mfa/models"
	mfaservice "github.com/infisical/api/internal/domain/platform/mfa/service"
	mfastore "github.com/infisical/api/internal/domain/platform/mfa/store"
	onetimetokenservice "github.com/infisical/api/internal/domain/platform/onetimetoken/service"
	useraccountstore "github.com/infisical/api/internal/domain/platform/useraccount/store"
	usersessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const MfaServiceName = "platform/mfa"

func init() {
	RegisterDomain(Domain{
		Name: MfaServiceName,
		Mount: func(w *Wiring) {
			cfg := w.Infra.Config
			stores := func(conn pgtx.Conn) mfaservice.Stores {
				return mfaservice.Stores{Users: useraccountstore.NewPostgres(conn), Factors: mfastore.NewPostgres(conn)}
			}
			svc := mfaservice.New(w.Logger, &mfaservice.Deps{
				Stores:   stores(pgtx.PoolConn(w.Infra.DB)),
				Tx:       pgtx.NewRunner(w.Infra.DB, stores),
				Keys:     w.Infra.KeyStore,
				Tokens:   Resolve[*onetimetokenservice.Service](w, OneTimeTokenServiceName),
				Mailer:   Resolve[mail.Mailer](w, Mailer),
				Cipher:   w.Services.Platform.KMS,
				Orgs:     mfaOrgs{db: w.Infra.DB},
				Sessions: mfaSessions{db: w.Infra.DB},
				Issuer:   Resolve[*usersessionservice.Service](w, UserSessionServiceName),
				Config: mfaservice.Config{
					SiteURL: cfg.SiteURL, IsSmtpConfigured: cfg.IsSmtpConfigured, IsCloud: cfg.IsCloud,
					AuthSecret: cfg.AuthSecret, MfaTokenLifetime: cfg.JWTMfaLifetime,
				},
			})
			Provide(w, MfaServiceName, svc)
			handler := mfahandler.New(svc, w.Logger, cfg.SiteURL, mfahandler.Cookies{Secure: cfg.HTTPSEnabled, IsCloud: cfg.IsCloud})
			w.Router.Route("/api/v1/user", handler.RegisterV1)
			w.Router.Route("/api/v2/users", handler.RegisterV2)
			w.Router.Route("/api/v2/mfa-sessions", handler.RegisterSessions)
			w.Router.Route("/api/v2/auth/mfa", handler.RegisterSignIn)
		},
	})
}

// TODO(port): organizations. The MFA settings of a user's root organizations are read from the
// organization tables directly until its service is on the base branch.
type mfaOrgs struct{ db pg.DB }

const mfaPolicyColumns = `root.id, COALESCE(root."enforceMfa", false), COALESCE(root."ssoMfaTrust"::text, ''),
	COALESCE(root."allowedMfaMethods"::text[], '{}')`

func scanMfaPolicy(row pgx.Row) (mfamodels.Policy, error) {
	var p mfamodels.Policy
	err := row.Scan(&p.OrgID, &p.EnforceMfa, &p.SsoMfaTrust, &p.AllowedMfaMethods)
	return p, err
}

func (o mfaOrgs) FindRootMfaPolicy(ctx context.Context, orgID string) (*mfamodels.Policy, error) {
	policy, err := scanMfaPolicy(o.db.Replica().QueryRow(ctx, `
		SELECT `+mfaPolicyColumns+`
		FROM organizations o JOIN organizations root ON root.id = COALESCE(o."rootOrgId", o.id)
		WHERE o.id = @orgId`, pgx.NamedArgs{"orgId": orgID}))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent organization is not an error
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErrf("mfaOrgs.FindRootMfaPolicy(orgId=%s): %w", orgID, err)
	}
	return &policy, nil
}

func (o mfaOrgs) ListMfaEnforcingPolicies(ctx context.Context, userID string) ([]mfamodels.Policy, error) {
	rows, err := o.db.Replica().Query(ctx, `
		SELECT DISTINCT `+mfaPolicyColumns+`
		FROM memberships m
		JOIN organizations o ON o.id = m."scopeOrgId"
		JOIN organizations root ON root.id = COALESCE(o."rootOrgId", o.id)
		WHERE m."actorUserId" = @userId AND m.scope = 'organization' AND root."enforceMfa" = true`,
		pgx.NamedArgs{"userId": userID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organizations").WithErrf("mfaOrgs.ListMfaEnforcingPolicies(userId=%s): %w", userID, err)
	}
	defer rows.Close()
	var policies []mfamodels.Policy
	for rows.Next() {
		policy, err := scanMfaPolicy(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to load organizations").WithErrf("mfaOrgs.ListMfaEnforcingPolicies: %w", err)
		}
		policies = append(policies, policy)
	}
	return policies, rows.Err()
}

// TODO(port): user-accounts sessions. The user agent of a login session is read from its row.
type mfaSessions struct{ db pg.DB }

func (s mfaSessions) FindSessionUserAgent(ctx context.Context, tokenVersionID, userID string) (string, error) {
	var userAgent *string
	err := s.db.Replica().QueryRow(ctx, `SELECT "userAgent" FROM auth_token_sessions WHERE id = @id AND "userId" = @userId`,
		pgx.NamedArgs{"id": tokenVersionID, "userId": userID}).Scan(&userAgent)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.DatabaseErr("Failed to load session").WithErrf("mfaSessions.FindSessionUserAgent: %w", err)
	}
	if userAgent == nil {
		return "", nil
	}
	return *userAgent, nil
}
