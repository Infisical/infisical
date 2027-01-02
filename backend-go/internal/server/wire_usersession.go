package server

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	usersessionhandler "github.com/infisical/api/internal/domain/platform/usersession/handler"
	usersessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	usersessionstore "github.com/infisical/api/internal/domain/platform/usersession/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/auth/apiauth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const UserSessionServiceName = "platform/usersession"

func init() {
	var handler *usersessionhandler.Handler
	RegisterDomain(Domain{
		Name: UserSessionServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			svc := usersessionservice.New(ctx, w.Logger, &usersessionservice.Deps{
				Store: usersessionstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Grace: usersessionstore.NewGraceCache(w.Infra.KeyStore),
				Users: sessionUsers{db: w.Infra.DB},
				Orgs: sessionOrgs{
					db: w.Infra.DB, authenticator: w.Services.Platform.ApiAuthenticator,
					defaultTokenExpiration: cfg.JWTRefreshLifetime,
				},
				RecentMfa: sessionRecentMfa{keys: w.Infra.KeyStore},
				Config: usersessionservice.Config{
					AuthSecret:           cfg.AuthSecret,
					AccessTokenLifetime:  cfg.JWTAuthLifetime,
					RefreshTokenLifetime: cfg.JWTRefreshLifetime,
				},
			})
			Provide(w, UserSessionServiceName, svc)
			handler = usersessionhandler.New(w.Logger, svc, cfg.HTTPSEnabled)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/auth", handler.RegisterAuth)
			w.Router.Route("/api/v2/users", handler.RegisterSessions)
		},
	})
}

type sessionUsers struct{ db pg.DB }

func (u sessionUsers) FindSessionUser(ctx context.Context, userID string) (*usersessionservice.SessionUser, error) {
	var (
		user        usersessionservice.SessionUser
		email       sql.Null[string]
		isAccepted  sql.Null[bool]
		isLocked    sql.Null[bool]
		lockedUntil sql.Null[time.Time]
	)
	err := u.db.Replica().QueryRow(ctx,
		`SELECT id::text, email, username, "isAccepted", "isLocked", "temporaryLockDateEnd" FROM users WHERE id = @id`,
		pgx.NamedArgs{"id": userID}).Scan(&user.ID, &email, &user.Username, &isAccepted, &isLocked, &lockedUntil)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent user is not an error
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load user").WithErrf("sessionUsers.FindSessionUser(userId=%s): %w", userID, err)
	}
	user.Email = email.V
	user.IsAccepted = isAccepted.V
	user.IsLocked = isLocked.V || (lockedUntil.Valid && lockedUntil.V.After(time.Now()))
	return &user, nil
}

// TODO(port): organizations, access-control. Until their services are on the base branch the
// organization, membership and login-record reads and writes query the tables directly.
type sessionOrgs struct {
	db                     pg.DB
	authenticator          *apiauth.ApiAuthenticator
	defaultTokenExpiration string
}

func (o sessionOrgs) FindOrg(ctx context.Context, orgID string) (*usersessionservice.Org, error) {
	var (
		org         usersessionservice.Org
		rootOrgID   sql.Null[string]
		parentOrgID sql.Null[string]
	)
	err := o.db.Replica().QueryRow(ctx,
		`SELECT id::text, name, "rootOrgId"::text, "parentOrgId"::text FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&org.ID, &org.Name, &rootOrgID, &parentOrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent organization is not an error
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErrf("sessionOrgs.FindOrg(orgId=%s): %w", orgID, err)
	}
	// A root organization is its own root.
	org.RootOrgID, org.ParentOrgID = org.ID, org.ID
	if rootOrgID.Valid {
		org.RootOrgID = rootOrgID.V
	}
	if parentOrgID.Valid {
		org.ParentOrgID = parentOrgID.V
	}
	return &org, nil
}

func (o sessionOrgs) FindMembership(ctx context.Context, userID, orgID string, anyStatus bool) (*usersessionservice.Membership, error) {
	var isActive bool
	err := o.db.Replica().QueryRow(ctx, `
		SELECT membership."isActive"
		FROM memberships membership
		WHERE membership.scope = 'organization'
		  AND membership."scopeOrgId" = @orgId
		  AND (
			membership."actorUserId" = @userId
			OR membership."actorGroupId" IN (
				SELECT grp.id FROM groups grp
				INNER JOIN user_group_membership ugm ON ugm."groupId" = grp.id
				WHERE ugm."userId" = @userId
			)
		  )
		  AND (@anyStatus OR membership.status = 'accepted' OR membership.status IS NULL)
		LIMIT 1`,
		pgx.NamedArgs{"userId": userID, "orgId": orgID, "anyStatus": anyStatus}).Scan(&isActive)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent membership is not an error
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization membership").
			WithErrf("sessionOrgs.FindMembership(userId=%s, orgId=%s): %w", userID, orgID, err)
	}
	return &usersessionservice.Membership{IsActive: isActive}, nil
}

func (o sessionOrgs) UserTokenExpiration(ctx context.Context, orgID string) (string, error) {
	var expiration sql.Null[string]
	err := o.db.Replica().QueryRow(ctx, `SELECT "userTokenExpiration" FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&expiration)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.DatabaseErr("Failed to load organization").WithErrf("sessionOrgs.UserTokenExpiration(orgId=%s): %w", orgID, err)
	}
	if expiration.V == "" {
		return o.defaultTokenExpiration, nil
	}
	return expiration.V, nil
}

func (o sessionOrgs) AssertSessionAllowed(ctx context.Context, user *usersessionservice.SessionUser, claims *usersessionservice.TokenClaims, orgID string) error {
	userUUID, err := uuid.Parse(user.ID)
	if err != nil {
		return errutil.Unauthorized("Invalid token").WithErr(err)
	}
	orgUUID, err := uuid.Parse(orgID)
	if err != nil {
		return errutil.Unauthorized("Invalid token").WithErr(err)
	}
	principal := &auth.Identity{
		AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, ActorID: userUUID,
		AuthMethod: auth.ActorAuthMethod(claims.AuthMethod), Email: user.Email, Username: user.Username,
	}
	if claims.IssuingRootOrgID != "" {
		if principal.SessionRootOrgID, err = uuid.Parse(claims.IssuingRootOrgID); err != nil {
			return errutil.Unauthorized("Invalid token").WithErr(err)
		}
	}
	_, err = o.authenticator.ForSession(ctx, principal, orgUUID)
	return err
}

func (o sessionOrgs) RecordUserLogin(ctx context.Context, userID, orgID, authMethod string) error {
	_, err := o.db.Primary().Exec(ctx, `
		UPDATE memberships SET "lastLoginAuthMethod" = @authMethod, "lastLoginTime" = now()
		WHERE "actorUserId" = @userId AND "scopeOrgId" = @orgId AND scope = 'organization'`,
		pgx.NamedArgs{"userId": userID, "orgId": orgID, "authMethod": authMethod})
	if err != nil {
		return errutil.DatabaseErr("Record user login").WithErrf("sessionOrgs.RecordUserLogin(userId=%s, orgId=%s): %w", userID, orgID, err)
	}
	return nil
}

// TODO(port): the MFA lockout cache moves here with the MFA factors of this unit.
type sessionRecentMfa struct{ keys keystore.KeyStore }

func (m sessionRecentMfa) ClearRecentMfaAuth(ctx context.Context, userID, sessionID string) error {
	if _, err := m.keys.DeleteItem(ctx, "recent-mfa-auth:"+userID+":"+sessionID); err != nil {
		return errutil.InternalServer("Failed to clear MFA state").WithErrf("sessionRecentMfa.ClearRecentMfaAuth: %w", err)
	}
	return nil
}
