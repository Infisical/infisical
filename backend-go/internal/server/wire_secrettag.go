package server

import (
	"context"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	tagshandler "github.com/infisical/api/internal/domain/secretsmanager/secrettag/handler"
	tagsservice "github.com/infisical/api/internal/domain/secretsmanager/secrettag/service"
	tagsstore "github.com/infisical/api/internal/domain/secretsmanager/secrettag/store"
	"github.com/infisical/api/internal/ee/services/license"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/gocasl"
)

func init() {
	var handler *tagshandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/secrettag",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := tagsservice.New(ctx, w.Logger, &tagsservice.Deps{
				Store:       tagsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission:  tagPermission{w.Services.Platform.Permission},
				Limits:      tagLimits{w.Infra.License},
				SecretCache: secretCache{db: w.Infra.DB, keyStore: w.Infra.KeyStore},
			})
			Provide(w, "secretsmanager/secrettag", svc)
			handler = tagshandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			for _, prefix := range []string{"/api/v1/projects", "/api/v1/workspace"} {
				w.Router.Route(prefix, handler.Register)
			}
		},
	})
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
