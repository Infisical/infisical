package server

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	providershandler "github.com/infisical/api/internal/domain/platform/appconnproviders/handler"
	providersservice "github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	providersstore "github.com/infisical/api/internal/domain/platform/appconnproviders/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/ee/services/license"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// AppConnectionAccess is the name other domains Resolve *providersservice.Access under, to use a
// connection as an actor.
const AppConnectionAccess = "platform/appconnproviders/access"

const AppConnectionLookups = "platform/appconnproviders/lookups"

const (
	appConnectionSubject       = "app-connections"
	appConnectionActionConnect = "connect-app-connections"
	// The timeout the TS provider clients share (EXTERNAL_REQUEST_TIMEOUT).
	appConnectionRequestTimeout = 15 * time.Second
)

func init() {
	var handler *providershandler.Handler
	RegisterDomain(Domain{
		Name: "platform/appconnproviders",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := providersstore.NewPostgres(pgtx.PoolConn(w.Infra.DB))
			permission := appConnectionConnectPermission{w.Services.Platform.Permission}
			cipher := appConnectionCipher{w}
			access := providersservice.NewAccess(ctx, w.Logger, &providersservice.AccessDeps{
				Store:      conn,
				Permission: permission,
				Plan:       appConnectionPlan{w.Infra.License},
				Cipher:     cipher,
			})
			Provide(w, AppConnectionAccess, access)
			policy := URLEgressPolicy(w.Infra.Config, false)
			lookups := providersservice.NewLookups(ctx, w.Logger, &providersservice.LookupsDeps{
				Connector: access,
				Plan:      appConnectionPlan{w.Infra.License},
				HTTP:      policy.HTTPClient(appConnectionRequestTimeout),
				Dial:      policy.DialContext,
				Cache:     w.Infra.KeyStore,
				Settings: providersservice.Settings{
					// TODO(port): instance-config. The TS backend lets the admin console override this value.
					HerokuOAuthClientSecret: w.Infra.Config.InfAppConnectionHerokuOAuthClientSecret,
				},
			})
			Provide(w, AppConnectionLookups, lookups)
			handler = providershandler.New(lookups)
			handler.SetCRUD(providersservice.NewCRUD(&providersservice.CRUDDeps{
				Store: conn, Permission: permission, Cipher: cipher, Plan: appConnectionPlan{w.Infra.License}, Validator: lookups,
				Limits:   appConnectionLimits{w},
				Projects: appConnectionProjects{pgtx.PoolConn(w.Infra.DB)},
				Tx:       pgtx.NewRunner(w.Infra.DB, providersstore.NewPostgres),
				Platform: lookups,
			}), w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/app-connections", handler.Register)
		},
	})
}

type appConnectionProjects struct{ conn pgtx.Conn }

// TODO(port): projects. Use its project lookup when available.
func (p appConnectionProjects) ProjectType(ctx context.Context, id string) (string, error) {
	var projectType string
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, "SELECT type FROM projects WHERE id = $1", id).Scan(&projectType)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.NotFound("Project with ID '%s' not found", id)
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find project").WithErr(err)
	}
	return projectType, nil
}

type appConnectionLimits struct{ w *Wiring }

func (a appConnectionLimits) GetResourceLimits(ctx context.Context, orgID string) licensemodels.ResourceLimits {
	return Resolve[*licenseservice.Service](a.w, licenseServiceName).GetResourceLimits(ctx, orgID)
}

// appConnectionConnectPermission checks Connect on one connection: a project connection answers to
// its project's permissions, an organization connection to its organization's.
type appConnectionConnectPermission struct{ permission *permission.Service }

func (p appConnectionConnectPermission) AssertConnect(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectID *string) error {
	fields := map[string]any{"connectionId": connectionID.String()}
	scope, action := "", "connect"
	if projectID != nil {
		scope, action = *projectID, appConnectionActionConnect
	}
	ability, err := p.ScopeAbility(ctx, actor, scope)
	if err != nil {
		return err
	}
	return ability.Assert(action, appConnectionSubject, fields)
}

func (p appConnectionConnectPermission) ScopeAbility(ctx context.Context, actor *auth.Identity, projectID string) (providersservice.ConnectionAbility, error) {
	if projectID != "" {
		resolved, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
			Actor:             actor.Actor,
			ActorID:           actor.ActorID,
			ProjectID:         projectID,
			ActorAuthMethod:   actor.AuthMethod,
			ActorOrgID:        actor.OrgID,
			ActionProjectType: permission.ActionProjectTypeAny,
		})
		if err != nil {
			return nil, err
		}
		return resolved.Permission.Rules, nil
	}

	if actor.AuthMode == auth.AuthModeOAuth && actor.OAuthScopes != nil {
		return nil, errutil.NotImplemented("App Connection organization permission for scoped OAuth tokens is not available").WithShownMessage()
	}
	// TODO(port): organizations. Replace with the org permission service, which also narrows a
	// delegated OAuth token to what its scopes allow.
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return nil, errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	grants, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			actor.OrgID, actor.Actor)
	}
	var rules []casl.Rule
	for _, grant := range grants {
		switch {
		case grant.Role == "admin":
			for _, action := range []string{"read", "create", "edit", "delete", "connect", "rotate-credentials"} {
				rules = append(rules, casl.Rule{Action: casl.StringList{action}, Subject: casl.StringList{appConnectionSubject}})
			}
		case grant.Role == "member":
			rules = append(rules, casl.Rule{Action: casl.StringList{"connect"}, Subject: casl.StringList{appConnectionSubject}})
		case grant.Permissions != nil:
			// Custom roles are stored as packed rules.
			var packed []gocasl.PackedRule
			if err := json.Unmarshal([]byte(*grant.Permissions), &packed); err != nil {
				continue
			}
			var custom []casl.Rule
			for _, rule := range gocasl.UnpackRules(packed) {
				custom = append(custom, casl.Rule{
					Action:     casl.StringList(rule.Action),
					Subject:    casl.StringList(rule.Subject),
					Conditions: map[string]any(rule.Conditions),
					Inverted:   rule.Inverted,
				})
			}
			rules = append(rules, custom...)
		}
	}
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read organization permissions").WithErrf("appConnectionConnectPermission(orgId=%s): %w", actor.OrgID, err)
	}
	return ability, nil
}

type appConnectionPlan struct{ license *license.Service }

func (p appConnectionPlan) HasEnterpriseAppConnections(ctx context.Context, orgID uuid.UUID) (bool, error) {
	plan, err := p.license.GetPlan(ctx, orgID.String())
	if err != nil {
		return false, err
	}
	return plan.EnterpriseAppConnections, nil
}

// appConnectionCipher encrypts credentials with the project's data key, or the organization's for
// an organization connection. The KMS domain is resolved per call because it is built by its own
// wire file in an undefined order.
type appConnectionCipher struct{ w *Wiring }

func (c appConnectionCipher) Encrypt(ctx context.Context, orgID uuid.UUID, projectID *string, plain []byte) ([]byte, error) {
	keys := Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys)
	if projectID != nil {
		cipher, err := keys.ProjectCipher(ctx, *projectID)
		if err != nil {
			return nil, err
		}
		return cipher.Encrypt(plain)
	}
	cipher, err := keys.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return cipher.Encrypt(plain)
}

func (c appConnectionCipher) Decrypt(ctx context.Context, orgID uuid.UUID, projectID *string, encrypted []byte) ([]byte, error) {
	keys := Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys)
	if projectID != nil {
		cipher, err := keys.ProjectCipher(ctx, *projectID)
		if err != nil {
			return nil, err
		}
		return cipher.Decrypt(encrypted)
	}
	cipher, err := keys.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(encrypted)
}
