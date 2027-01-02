package server

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	readmodels "github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/models"
	readservice "github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/service"
	readstore "github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/store"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ProvidedSecretReadActivity is the *readservice.Service secret read routes record reads with.
const ProvidedSecretReadActivity = "secretsmanager/secretreadactivity"

func init() {
	var svc *readservice.Service
	RegisterDomain(Domain{
		Name: ProvidedSecretReadActivity,
		Build: func(ctx context.Context, w *Wiring) error {
			svc = readservice.New(ctx, w.Logger, &readservice.Deps{
				Store:    readstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				KeyStore: w.Infra.KeyStore,
				Folders:  readFolders{db: w.Infra.DB},
				Replicas: readReplicas{db: w.Infra.DB},
			})
			Provide(w, ProvidedSecretReadActivity, svc)
			return nil
		},
		Start: func(_ context.Context, w *Wiring) error {
			crons := Resolve[*cron.Manager](w, ProvidedCron)
			secondary := w.Infra.Config.IsSecondaryInstance
			if err := crons.Register(cron.Job{
				Name: cron.JobSecretReadActivityFlush, Pattern: "* * * * *", RunHashTTL: time.Hour,
				// Cut off before the consumer lock can expire, so a slow run never overlaps the next one.
				HandlerTimeout: 4 * time.Minute, Disabled: secondary, Handler: svc.ConsumeReadStream,
			}); err != nil {
				return err
			}
			return crons.Register(cron.Job{
				Name: cron.JobSecretReadActivityPrune, Pattern: "15 1 * * *", RunHashTTL: 3 * 24 * time.Hour,
				Disabled: secondary, Handler: svc.MaintainPartitions,
			})
		},
	})
}

// readFolders reads secret_folders directly.
// TODO(port): secret-folders adapter; switch to the folder domain service once it exposes a project tree.
type readFolders struct{ db pg.DB }

func (f readFolders) ListProjectFolders(ctx context.Context, projectID string) ([]readmodels.Folder, error) {
	rows, err := f.db.Replica().Query(ctx, `
		SELECT f.id::text, f."parentId"::text, f."envId"::text, e.slug, f.name, COALESCE(f."isReserved", false)
		FROM secret_folders f JOIN project_environments e ON e.id = f."envId"
		WHERE e."projectId" = @projectId`, pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project folders").WithErrf("readFolders.ListProjectFolders(%s): %w", projectID, err)
	}
	folders, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (readmodels.Folder, error) {
		var folder readmodels.Folder
		err := row.Scan(&folder.ID, &folder.ParentID, &folder.EnvID, &folder.Environment, &folder.Name, &folder.IsReserved)
		return folder, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project folders").WithErrf("readFolders.ListProjectFolders(%s): %w", projectID, err)
	}
	return folders, nil
}

// readReplicas reads secrets_v2 and secret_imports directly.
// TODO(port): secrets-crud adapter; switch to the secrets and secret-imports domain services.
type readReplicas struct{ db pg.DB }

func (r readReplicas) FindSecretsInFolders(ctx context.Context, folderIDs []string, sharedOnly bool) ([]readservice.SecretRef, error) {
	if len(folderIDs) == 0 {
		return nil, nil
	}
	rows, err := r.db.Replica().Query(ctx, `
		SELECT id::text, "folderId"::text, key FROM secrets_v2
		WHERE "folderId" = ANY(@folderIds::uuid[]) AND (NOT @sharedOnly OR type = 'shared')`,
		pgx.NamedArgs{"folderIds": folderIDs, "sharedOnly": sharedOnly})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secrets").WithErrf("readReplicas.FindSecretsInFolders: %w", err)
	}
	refs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (readservice.SecretRef, error) {
		var ref readservice.SecretRef
		err := row.Scan(&ref.ID, &ref.FolderID, &ref.Key)
		return ref, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secrets").WithErrf("readReplicas.FindSecretsInFolders: %w", err)
	}
	return refs, nil
}

func (r readReplicas) FindImportSources(ctx context.Context, importIDs []string) ([]readservice.ImportSource, error) {
	rows, err := r.db.Replica().Query(ctx, `
		SELECT i.id::text, e.slug, i."importPath" FROM secret_imports i JOIN project_environments e ON e.id = i."importEnv"
		WHERE i.id::text = ANY(@ids::text[])`, pgx.NamedArgs{"ids": importIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret imports").WithErrf("readReplicas.FindImportSources: %w", err)
	}
	sources, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (readservice.ImportSource, error) {
		var source readservice.ImportSource
		err := row.Scan(&source.ID, &source.Environment, &source.Path)
		return source, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret imports").WithErrf("readReplicas.FindImportSources: %w", err)
	}
	return sources, nil
}
