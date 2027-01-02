package server

import (
	"context"
	"errors"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"time"

	"github.com/jackc/pgx/v5"

	mihandler "github.com/infisical/api/internal/domain/platform/machineidentity/handler"
	miservice "github.com/infisical/api/internal/domain/platform/machineidentity/service"
	mistore "github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// MachineIdentity is what this capability provides to the other auth method
// units: Provide(w, "platform/machineidentity", *MachineIdentity).
type MachineIdentity struct {
	AccessTokens *miservice.AccessTokens
	// Login is the pipeline an auth method issues its tokens through.
	Login *miservice.Login
	// LoginRateLimit is the per-organization limit a login route applies once it knows the identity.
	LoginRateLimit *ratelimit.IdentityLoginLimiter
}

func init() {
	var accessTokens *mihandler.AccessTokenHandler
	var universalAuth *mihandler.UniversalAuthHandler
	var universalAuthAdmin *mihandler.UniversalAuthAdminHandler
	var tokenAuth *mihandler.TokenAuthHandler
	var identities *mihandler.IdentityHandler
	var orgIdentities *mihandler.OrgIdentityHandler
	var projectIdentities *mihandler.ProjectIdentityHandler
	RegisterDomain(Domain{
		Name: "platform/machineidentity",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			pool := pgtx.PoolConn(w.Infra.DB)
			memberships := identityMemberships{db: w.Infra.DB}
			organizations := identityOrganizations{db: w.Infra.DB}

			tokens := miservice.NewAccessTokens(w.Logger, miservice.AccessTokenDeps{
				Config: miservice.AccessTokenConfig{
					AuthSecret:                 cfg.AuthSecret,
					MaxTokenAgeSeconds:         int64(cfg.MaxMachineIdentityTokenAgeSeconds),
					LegacyExpirationEnforcedAt: cfg.LegacyIdentityAccessTokenExpirationEnforcedAt,
				},
				AccessTokens:    mistore.NewAccessTokenPostgres(pool),
				Revocations:     mistore.NewRevocationPostgres(pool),
				Tx:              pgtx.NewRunner(w.Infra.DB, machineIdentityStores),
				RevocationCache: mistore.NewRevocationCache(w.Infra.KeyStore),
				TokenUses:       mistore.NewTokenUsesCache(w.Infra.KeyStore),
				TrustedIPs:      mistore.NewTrustedIPCache(w.Infra.KeyStore, w.Logger),
				Memberships:     memberships,
				Organizations:   organizations,
			})
			login := miservice.NewLogin(w.Logger, miservice.LoginDeps{
				Identities:    mistore.NewIdentityPostgres(pool),
				Organizations: organizations,
				Memberships:   memberships,
				LoginRecorder: memberships,
				LastLogin:     mistore.NewLastLoginDebounceCache(w.Infra.KeyStore),
				AccessTokens:  tokens,
			})
			// Client secrets are hashed and compared in the mode this decides.
			// TODO(port): crypto — the server should decide the FIPS mode once at boot.
			if _, err := fips.Initialize(ctx, cfg.FipsEnabled, storedFipsSetting(w.Infra.DB)); err != nil {
				return err
			}
			admin := newAuthMethodAdmin(w, tokens)
			universalAuthService := miservice.NewUniversalAuth(w.Logger, miservice.UniversalAuthDeps{
				UniversalAuths:    mistore.NewUniversalAuthPostgres(pool),
				ClientSecrets:     mistore.NewClientSecretPostgres(pool),
				ClientSecretUsage: mistore.NewClientSecretUsageDebounceCache(w.Infra.KeyStore),
				Lockouts:          mistore.NewLockoutCache(w.Infra.KeyStore, w.Logger),
				Login:             login,
				Admin:             admin,
				AccessTokens:      tokens,
				Limits:            identityPlans{w},
				SaltRounds:        cfg.SaltRounds,
			})
			universalAuthAdmin = mihandler.NewUniversalAuthAdminHandler(universalAuthService, w.Services.Platform.AuditLog, identityTelemetry{w})
			universalAuth = mihandler.NewUniversalAuthHandler(universalAuthService, mihandler.NewLoginAudit(w.Services.Platform.AuditLog))
			membershipWriter := newIdentityMembershipWriter(w.Infra.DB)
			orgAccess := orgIdentityAccess{permissions: identityPermissions{db: w.Infra.DB, permission: w.Services.Platform.Permission}}
			projectAccess := projectIdentityAccess{permission: w.Services.Platform.Permission, org: orgAccess}
			identityService := miservice.NewIdentities(miservice.IdentitiesDeps{
				Identities:       mistore.NewIdentityPostgres(pool),
				Memberships:      memberships,
				Access:           orgAccess,
				ProjectAccess:    projectAccess,
				ProjectMembers:   newProjectIdentityMembers(w.Infra.DB, projectAccess),
				Lockouts:         mistore.NewLockoutCache(w.Infra.KeyStore, w.Logger),
				Roles:            identityRoleGrants{w: w, access: orgAccess},
				Seats:            identitySeats{w},
				MembershipWriter: membershipWriter,
				Metadata:         identityMetadata{db: w.Infra.DB},
				Alerts:           identityAlerts{membershipWriter},
				Admins:           instanceAdminIdentities{db: w.Infra.DB},
				RootOrgs:         identityRootOrgs{db: w.Infra.DB},
				AccessTokens:     tokens,
				Tx:               pgtx.NewRunner(w.Infra.DB, machineIdentityStores),
			})
			identities = mihandler.NewIdentityHandler(identityService, w.Services.Platform.AuditLog, identityTelemetry{w})
			orgIdentities = mihandler.NewOrgIdentityHandler(identityService, w.Services.Platform.AuditLog)
			projectIdentities = mihandler.NewProjectIdentityHandler(identityService, w.Services.Platform.AuditLog)
			tokenAuth = newTokenAuthHandler(w, admin, tokens, login)
			Provide(w, "platform/machineidentity", &MachineIdentity{AccessTokens: tokens, Login: login, LoginRateLimit: newIdentityLoginLimiter(w)})

			accessTokens = mihandler.NewAccessTokenHandler(tokens, mihandler.ClientCertificateHeaders{
				Leaf:  cfg.IdentityTLSCertAuthClientCertificateHeaderKey,
				Chain: cfg.IdentityTLSCertAuthClientCertificateChainHeaderKey,
			})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/identities", func(r *route.Router) { identities.Register(r) })
			w.Router.Route("/api/v1/organization", func(r *route.Router) { orgIdentities.Register(r) })
			w.Router.Route("/api/v1/projects", func(r *route.Router) { projectIdentities.Register(r) })
			w.Router.Route("/api/v1/auth", func(r *route.Router) {
				accessTokens.Register(r)
				universalAuth.Register(r)
				universalAuthAdmin.Register(r)
				tokenAuth.Register(r)
			})
		},
	})
}

func storedFipsSetting(db pg.DB) fips.SettingReader {
	return func(ctx context.Context) (*bool, error) {
		var enabled *bool
		err := db.Primary().QueryRow(ctx, `SELECT "fipsEnabled" FROM super_admin LIMIT 1`).Scan(&enabled)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil //nolint:nilnil // fresh deployment
		}
		if err != nil {
			return nil, errutil.DatabaseErr("Read FIPS setting").WithErr(err)
		}
		return enabled, nil
	}
}

// identityMemberships reads and stamps identity memberships.
// TODO(port): access-control — replace with its membership service.
type identityMemberships struct{ db pg.DB }

func (m identityMemberships) FindEffectiveOrgMembership(ctx context.Context, identityID, orgID string) (*miservice.OrgMembership, error) {
	// The identity's own row decides, even when inactive; a group's row only stands in when there is none.
	var membership miservice.OrgMembership
	err := m.db.Replica().QueryRow(ctx, `
		SELECT m."isActive" FROM memberships m
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId::uuid
		  AND (m."actorIdentityId" = @identityId::uuid
		    OR m."actorGroupId" IN (SELECT g."groupId" FROM identity_group_membership g WHERE g."identityId" = @identityId::uuid))
		  AND (m.status = 'accepted' OR m.status IS NULL)
		ORDER BY (m."actorIdentityId" = @identityId::uuid) DESC NULLS LAST
		LIMIT 1`, pgx.NamedArgs{"identityId": identityID, "orgId": orgID}).Scan(&membership.IsActive)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find effective org membership").WithErr(err)
	}
	return &membership, nil
}

func (m identityMemberships) RecordIdentityLogin(ctx context.Context, identityID, orgID string, projectID *string, method auth.IdentityAuthMethod) error {
	query := `UPDATE memberships SET "lastLoginAuthMethod" = @method, "lastLoginTime" = @at
		WHERE scope = 'organization' AND "scopeOrgId" = @orgId::uuid AND "actorIdentityId" = @identityId::uuid`
	args := pgx.NamedArgs{"method": string(method), "at": time.Now(), "orgId": orgID, "identityId": identityID}
	if projectID != nil && *projectID != "" {
		query = `UPDATE memberships SET "lastLoginAuthMethod" = @method, "lastLoginTime" = @at
			WHERE scope = 'project' AND "scopeOrgId" = @orgId::uuid AND "scopeProjectId" = @projectId AND "actorIdentityId" = @identityId::uuid`
		args["projectId"] = *projectID
	}
	if _, err := m.db.Primary().Exec(ctx, query, args); err != nil {
		return errutil.DatabaseErr("Record identity login").WithErr(err)
	}
	return nil
}

// identityOrganizations reads organizations, including ones pending deletion.
// TODO(port): org-management — replace with its organization service.
type identityOrganizations struct{ db pg.DB }

const identityOrgColumns = `id::text, name, slug, COALESCE("rootOrgId"::text, ''), COALESCE("parentOrgId"::text, '')`

func (o identityOrganizations) find(ctx context.Context, where string, args pgx.NamedArgs) (*miservice.Org, error) {
	var org miservice.Org
	err := o.db.Replica().QueryRow(ctx, `SELECT `+identityOrgColumns+` FROM organizations WHERE `+where+` LIMIT 1`, args).
		Scan(&org.ID, &org.Name, &org.Slug, &org.RootOrgID, &org.ParentOrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find organization").WithErr(err)
	}
	return &org, nil
}

func (o identityOrganizations) FindAnyOrganization(ctx context.Context, orgID string) (*miservice.Org, error) {
	return o.find(ctx, `id = @id::uuid`, pgx.NamedArgs{"id": orgID})
}

func (o identityOrganizations) FindSubOrganizationInRootBySlug(ctx context.Context, rootOrgID, slug string) (*miservice.Org, error) {
	return o.find(ctx, `"rootOrgId" = @rootOrgId::uuid AND slug = @slug`, pgx.NamedArgs{"rootOrgId": rootOrgID, "slug": slug})
}
