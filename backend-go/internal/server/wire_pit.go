package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	pithandler "github.com/infisical/api/internal/domain/secretsmanager/pit/handler"
	pitservice "github.com/infisical/api/internal/domain/secretsmanager/pit/service"
	pitstore "github.com/infisical/api/internal/domain/secretsmanager/pit/store"
	foldermodels "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	foldersstore "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

func init() {
	var handler *pithandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/pit",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			svc := pitservice.New(ctx, w.Logger, &pitservice.Deps{
				Commits:    pitstore.NewPostgres(pgtx.PoolConn(db)),
				Permission: commitPermission{w.Services.Platform.Permission},
				Folders:    folderPaths{db: db, folders: foldersstore.NewPostgres(pgtx.PoolConn(db))},
			})
			handler = pithandler.New(svc, folderAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pit", handler.RegisterPIT)
			w.Router.Route("/api/v1/secret/{secretId}/secret-versions", pithandler.RegisterSecretVersionsV1)
			w.Router.Route("/api/v2/secret-versions", pithandler.RegisterSecretVersionsV2)
		},
	})
}

type commitPermission struct{ permission *permission.Service }

func (p commitPermission) CanReadCommits(ctx context.Context, actor *auth.Identity, projectID, environment, secretPath string) (bool, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return false, err
	}
	return gocasl.Can(result.Permission.Ability, project.CommitsActionRead, project.CommitsSubject{Environment: environment, SecretPath: secretPath}), nil
}

// folderPaths mirrors folderDAL.findBySecretPath: the path is validated first and a deleted environment has no folders.
type folderPaths struct {
	db      pg.DB
	folders foldersstore.Store
}

func (f folderPaths) FindBySecretPath(ctx context.Context, projectID, environment, secretPath string) (*uuid.UUID, error) {
	if !foldermodels.ValidSecretPath(secretPath) {
		return nil, errutil.BadRequest("Invalid secret path. Only alphanumeric characters, dashes, and underscores are allowed.")
	}
	segments := foldermodels.Segments(secretPath)
	for _, s := range segments {
		if !foldermodels.ValidName(s) {
			return nil, errutil.BadRequest("Invalid folder name")
		}
	}
	var envID uuid.UUID
	err := f.db.Replica().QueryRow(ctx, `SELECT id FROM project_environments
		WHERE "projectId" = @projectId AND slug = @slug AND "deleteAfter" IS NULL`,
		pgx.NamedArgs{"projectId": projectID, "slug": environment}).Scan(&envID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("server.folderPaths(env=%s): %w", environment, err)
	}
	all, err := f.folders.ListByEnv(ctx, envID)
	if err != nil {
		return nil, err
	}
	folder := foldermodels.NewTree(all).Resolve(segments)
	if folder == nil {
		return nil, nil
	}
	id := folder.ID()
	return &id, nil
}
