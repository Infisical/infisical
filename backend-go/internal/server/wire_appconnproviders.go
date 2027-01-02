package server

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"

	providershandler "github.com/infisical/api/internal/domain/platform/appconnproviders/handler"
	providersservice "github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	providersstore "github.com/infisical/api/internal/domain/platform/appconnproviders/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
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
			access := providersservice.NewAccess(ctx, w.Logger, &providersservice.AccessDeps{
				Store:      providersstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: appConnectionConnectPermission{w.Services.Platform.Permission},
				Plan:       appConnectionPlan{w.Infra.License},
				Cipher:     appConnectionCipher{w},
			})
			Provide(w, AppConnectionAccess, access)
			policy := URLEgressPolicy(w.Infra.Config, false)
			lookups := providersservice.NewLookups(ctx, w.Logger, &providersservice.LookupsDeps{
				Connector: access,
				Plan:      appConnectionPlan{w.Infra.License},
				HTTP:      policy.HTTPClient(appConnectionRequestTimeout),
				Dial:      policy.DialContext,
				Settings: providersservice.Settings{
					// TODO(port): instance-config. The TS backend lets the admin console override this value.
					HerokuOAuthClientSecret: w.Infra.Config.InfAppConnectionHerokuOAuthClientSecret,
				},
			})
			Provide(w, AppConnectionLookups, lookups)
			handler = providershandler.New(lookups)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/app-connections", handler.Register)
		},
	})
}

// appConnectionConnectPermission checks Connect on one connection: a project connection answers to
// its project's permissions, an organization connection to its organization's.
type appConnectionConnectPermission struct{ permission *permission.Service }

func (p appConnectionConnectPermission) AssertConnect(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectID *string) error {
	fields := map[string]any{"connectionId": connectionID.String()}
	if projectID != nil {
		resolved, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
			Actor:             actor.Actor,
			ActorID:           actor.ActorID,
			ProjectID:         *projectID,
			ActorAuthMethod:   actor.AuthMethod,
			ActorOrgID:        actor.OrgID,
			ActionProjectType: permission.ActionProjectTypeAny,
		})
		if err != nil {
			return err
		}
		return resolved.Permission.Rules.Assert(appConnectionActionConnect, appConnectionSubject, fields)
	}

	// TODO(port): organizations. Replace with the org permission service, which also narrows a
	// delegated OAuth token to what its scopes allow.
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	grants, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return err
	}
	if !member {
		return errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			actor.OrgID, actor.Actor)
	}
	connect := casl.Rule{Action: casl.StringList{appConnectionActionConnect}, Subject: casl.StringList{appConnectionSubject}}
	var rules []casl.Rule
	for _, grant := range grants {
		switch {
		// The built-in admin and member roles both hold Connect on every connection.
		case grant.Role == "admin" || grant.Role == "member":
			rules = append(rules, connect)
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
		return errutil.InternalServer("Failed to read organization permissions").WithErrf("appConnectionConnectPermission(orgId=%s): %w", actor.OrgID, err)
	}
	return ability.Assert(appConnectionActionConnect, appConnectionSubject, fields)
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
