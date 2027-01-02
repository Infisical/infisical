package server

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	tagshandler "github.com/infisical/api/internal/domain/secretsmanager/secrettag/handler"
	tagsservice "github.com/infisical/api/internal/domain/secretsmanager/secrettag/service"
	tagsstore "github.com/infisical/api/internal/domain/secretsmanager/secrettag/store"
	"github.com/infisical/api/internal/ee/services/license"
	"github.com/infisical/api/internal/ee/services/ratelimit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/auth/apiauth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/server/api"
	"github.com/infisical/gocasl"
)

// registerDomainRoutes mounts every internal/domain handler on the typed router.
// A new domain adds its store/service/handler construction and one r.Route line here.
func registerDomainRoutes(ctx context.Context, mux chi.Router, logger *slog.Logger, infra *api.Infra, svc *api.Services) *route.Spec {
	spec := route.NewSpec()
	r := route.NewRouter(mux, newRouteHooks(logger, svc.Platform), spec)

	tags := tagshandler.New(tagsservice.New(ctx, logger, &tagsservice.Deps{
		Store:       tagsstore.NewPostgres(infra.DB),
		Permission:  tagPermission{svc.Platform.Permission},
		Limits:      tagLimits{infra.License},
		SecretCache: secretCache{db: infra.DB, keyStore: infra.KeyStore},
	}))
	for _, prefix := range []string{"/api/v1/projects", "/api/v1/workspace"} {
		r.Route(prefix, tags.Register)
	}

	mux.Get("/api/docs/json", spec.Handler())
	return spec
}

var (
	authModes = map[auth.AuthMode]apiauth.AuthMode{
		auth.AuthModeJWT:                 apiauth.JWTAuth,
		auth.AuthModeIdentityAccessToken: apiauth.IdentityAccessTokenAuth,
		auth.AuthModeServiceToken:        apiauth.ServiceTokenAuth,
	}
	rateLimitPresets = map[route.RateLimit]ratelimit.Preset{
		route.ReadLimit:             ratelimit.PresetRead,
		route.WriteLimit:            ratelimit.PresetWrite,
		route.SecretsLimit:          ratelimit.PresetSecrets,
		route.AuthLimit:             ratelimit.PresetAuth,
		route.MfaLimit:              ratelimit.PresetMfa,
		route.PublicEndpointLimit:   ratelimit.PresetPublicEndpoint,
		route.InviteUserLimit:       ratelimit.PresetInviteUser,
		route.IdentityCreationLimit: ratelimit.PresetIdentityCreation,
		route.ProjectCreationLimit:  ratelimit.PresetProjectCreation,
	}
)

func newRouteHooks(logger *slog.Logger, platform *api.PlatformServices) *route.Hooks {
	return &route.Hooks{
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			modes := make([]apiauth.AuthMode, 0, len(spec.Modes))
			for _, mode := range spec.Modes {
				mapped, ok := authModes[mode]
				if !ok {
					panic("server: no authenticator for auth mode " + string(mode))
				}
				modes = append(modes, mapped)
			}
			return platform.ApiAuthenticator.RequireAuth(apiauth.WithAuthModes(modes...))
		},
		RateLimit: func(limit route.RateLimit) func(http.Handler) http.Handler {
			preset, ok := rateLimitPresets[limit]
			if !ok {
				panic("server: no rate limit preset for " + string(limit))
			}
			return platform.RateLimit.Middleware(preset)
		},
		WriteError: httpx.NewErrorWriter(logger).Write,
	}
}

type tagPermission struct{ permission *permission.Service }

func (p tagPermission) AssertTags(ctx context.Context, actor *auth.Identity, projectID string, action tagsservice.Action) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return err
	}
	actions := map[tagsservice.Action]gocasl.ActionFor[project.TagsSubject]{
		tagsservice.ActionRead: project.TagsActionRead, tagsservice.ActionCreate: project.TagsActionCreate,
		tagsservice.ActionEdit: project.TagsActionEdit, tagsservice.ActionDelete: project.TagsActionDelete,
	}
	if !gocasl.Can(result.Permission.Ability, actions[action], project.TagsSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubTags).WithName("PermissionDenied")
	}
	return nil
}

type tagLimits struct{ license *license.Service }

func (l tagLimits) MaxTagsPerProject(ctx context.Context, orgID uuid.UUID) (*int, error) {
	plan, err := l.license.GetPlan(ctx, orgID.String())
	if err != nil {
		return nil, err
	}
	return plan.SecretsTagsPerProjectLimit, nil
}

// secretCache ports invalidateSecretCacheByProjectId (secret-v2-bridge-dal.ts):
// bump the project's DAL version and drop today's secret ETag, for the project
// and every project that imports its folders through a grant.
type secretCache struct {
	db       pg.DB
	keyStore keystore.KeyStore
}

func (c secretCache) InvalidateProject(ctx context.Context, projectID string) error {
	rows, err := c.db.Replica().Query(ctx,
		`SELECT "targetProjectId" FROM project_folder_grants WHERE "sourceProjectId" = @projectId GROUP BY "targetProjectId"`,
		pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return errutil.DatabaseErr("Failed to invalidate secret cache").WithErrf("secretCache.InvalidateProject: %w", err)
	}
	targets, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return errutil.DatabaseErr("Failed to invalidate secret cache").WithErrf("secretCache.InvalidateProject: %w", err)
	}
	stamp := time.Now().UTC().Format("20060102")
	for _, id := range append([]string{projectID}, targets...) {
		if _, err := c.db.Primary().Exec(ctx, `
			INSERT INTO key_value_store (key, "integerValue", "expiresAt") VALUES (@key, 1, @expiresAt)
			ON CONFLICT (key) DO UPDATE SET "integerValue" = key_value_store."integerValue" + 1, "expiresAt" = @expiresAt`,
			pgx.NamedArgs{"key": "secret-manager:" + id + ":secrets_v2-dal-version", "expiresAt": time.Now().Add(15 * time.Minute)}); err != nil {
			return errutil.DatabaseErr("Failed to invalidate secret cache").WithErrf("secretCache.InvalidateProject: %w", err)
		}
		if _, err := c.keyStore.DeleteItem(ctx, "secret-etag:"+id+":"+stamp); err != nil {
			return errutil.InternalServer("Failed to invalidate secret cache").WithErrf("secretCache.InvalidateProject: %w", err)
		}
	}
	return nil
}
