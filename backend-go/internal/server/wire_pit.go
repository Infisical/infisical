package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	commitmodels "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	commitservice "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/service"
	pithandler "github.com/infisical/api/internal/domain/secretsmanager/pit/handler"
	pitservice "github.com/infisical/api/internal/domain/secretsmanager/pit/service"
	pitstore "github.com/infisical/api/internal/domain/secretsmanager/pit/store"
	foldermodels "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	foldersstore "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/permission/secretmanager"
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
				Tx:         pgtx.NewRunner(db, pitstore.NewPostgres),
				Permission: commitPermission{w.Services.Platform.Permission},
				Folders:    folderPaths{db: db, folders: foldersstore.NewPostgres(pgtx.PoolConn(db))},
				Ciphers:    pitCiphers{w},
				States:     pitStates{w},
			})
			handler = pithandler.New(svc, folderAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pit", handler.RegisterPIT)
			w.Router.Route("/api/v1/secret/{secretId}/secret-versions", handler.RegisterSecretVersionsV1)
			w.Router.Route("/api/v2/secret-versions", handler.RegisterSecretVersionsV2)
		},
	})
}

type commitPermission struct{ permission *permission.Service }

func (p commitPermission) ProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) (pitservice.Access, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	return commitAccess{ability: result.Permission.Ability, secrets: secretmanager.NewSecretAccessChecker(result.Permission.Ability)}, nil
}

type commitAccess struct {
	ability *gocasl.Ability
	secrets *secretmanager.SecretAccessChecker
}

func (a commitAccess) CanReadCommits(environment, secretPath string) bool {
	return gocasl.Can(a.ability, project.CommitsActionRead, project.CommitsSubject{Environment: environment, SecretPath: secretPath})
}

func (a commitAccess) CanEditSecret(environment, secretPath, key string, tagSlugs []string) bool {
	return gocasl.Can(a.ability, project.SecretActionEdit, project.SecretSubject{
		Environment: environment, SecretPath: secretPath, SecretName: key, SecretTags: tagSlugs,
	})
}

func (a commitAccess) CanReadSecretValue(environment, secretPath, key string, tagSlugs []string) bool {
	return a.secrets.CanReadSecretValue(environment, secretPath, key, tagSlugs)
}

type pitCiphers struct{ w *Wiring }

func (c pitCiphers) ProjectEncrypter(ctx context.Context, projectID string) (pitservice.Encrypter, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
}

func (c pitCiphers) ProjectDecrypter(ctx context.Context, projectID string) (pitservice.Decrypter, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
}

type pitStates struct{ w *Wiring }

func (s pitStates) StateAtCommit(ctx context.Context, commitID uuid.UUID, projectID string) ([]commitmodels.Resource, error) {
	commits := Resolve[*commitservice.Service](s.w, FolderCommitServiceName)
	commit, err := commits.FindProjectCommit(ctx, commitID, projectID)
	if err != nil {
		return nil, err
	}
	if commit == nil {
		return nil, errutil.NotFound("Commit with ID '%s' not found", commitID)
	}
	state, err := commits.StateAt(ctx, commit)
	if err != nil {
		return nil, err
	}
	return state.Resources(), nil
}

func (s pitStates) Compare(ctx context.Context, currentID, targetID uuid.UUID, projectID string) ([]commitmodels.Difference, error) {
	commits := Resolve[*commitservice.Service](s.w, FolderCommitServiceName)
	current, err := commits.FindProjectCommit(ctx, currentID, projectID)
	if err != nil {
		return nil, err
	}
	target, err := commits.FindProjectCommit(ctx, targetID, projectID)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, errutil.NotFound("Commit with ID %s not found", targetID)
	}
	return commits.Compare(ctx, current, target, commitmodels.DiffCreate)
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

// Locate mirrors folderDAL.findSecretPathByFolderIds: the folder's path within an environment of the project.
func (f folderPaths) Locate(ctx context.Context, projectID string, folderID uuid.UUID) (*pitservice.Location, error) {
	var (
		envID uuid.UUID
		loc   pitservice.Location
	)
	err := f.db.Replica().QueryRow(ctx, `SELECT e.id, e.slug, f.name FROM secret_folders f
		JOIN project_environments e ON e.id = f."envId"
		WHERE f.id = @folderId AND e."projectId" = @projectId`,
		pgx.NamedArgs{"folderId": folderID, "projectId": projectID}).Scan(&envID, &loc.EnvSlug, &loc.FolderName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("server.folderPaths.Locate(folder=%s): %w", folderID, err)
	}
	all, err := f.folders.ListByEnv(ctx, envID)
	if err != nil {
		return nil, err
	}
	tree := foldermodels.NewTree(all)
	if tree.Find(folderID) == nil {
		return nil, nil
	}
	if loc.Path, err = tree.Path(folderID); err != nil {
		return nil, err
	}
	return &loc, nil
}
