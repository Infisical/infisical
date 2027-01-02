package server

import (
	"context"
	"errors"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/objectstorage"
	"github.com/infisical/api/internal/platform/pg"
)

// ObjectStorageService is the name other domains Resolve the *objectstorage.Service under.
const ObjectStorageService = "platform/objectstorage"

const (
	objectStorageCheckTimeout = 2 * time.Minute
	objectStorageHTTPTimeout  = 15 * time.Second
)

func init() {
	RegisterDomain(Domain{
		Name: ObjectStorageService,
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			// TODO(port): config-env. Read OBJECT_STORAGE_S3_* from config.Config once it carries them.
			defaultStorage, issues := objectstorage.DefaultStorageFromEnv(os.Getenv)
			if len(issues) > 0 {
				return errors.New("object storage configuration: " + strings.Join(issues, "; "))
			}

			policy := egress.Policy{AllowInternal: cfg.AllowInternalIPConnections || cfg.IsDevelopmentMode}
			svc := objectstorage.New(objectstorage.Deps{
				Logger:      w.Logger,
				Default:     defaultStorage,
				Connections: storageConnections{db: w.Infra.DB},
				Counter:     w.Infra.KeyStore,
				OpenBucket:  objectstorage.OpenS3Bucket(objectstorage.S3Options{UseFIPSEndpoint: cfg.FipsEnabled, Endpoint: ""}),
				IsCloud:     cfg.IsCloud,
				SiteURL:     cfg.SiteURL,
				HTTP:        policy.HTTPClient(objectStorageHTTPTimeout),
				// TODO(port): telemetry. Record the upload counter once the metrics package exists.
				ObserveUpload: nil,
				Now:           nil,
			})
			Provide(w, ObjectStorageService, svc)

			// The check only logs what an operator must fix, so startup does not wait for it.
			go func() {
				checkCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), objectStorageCheckTimeout)
				defer cancel()
				svc.CheckDefaultStorage(checkCtx)
			}()
			return nil
		},
		Mount: func(*Wiring) {},
	})
}

// storageConnections reads app connections for external buckets.
// TODO(port): app-connections. Replace with that unit's service once it lands.
type storageConnections struct {
	db pg.DB
}

func (c storageConnections) Find(ctx context.Context, id string) (*objectstorage.Connection, error) {
	var connection objectstorage.Connection
	err := c.db.Replica().QueryRow(ctx,
		`SELECT "id"::text, "orgId"::text, "name", "app" FROM "app_connections" WHERE "id"::text = @id`,
		pgx.NamedArgs{"id": id},
	).Scan(&connection.ID, &connection.OrgID, &connection.Name, &connection.App)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load app connection").WithErrf("storageConnections.Find(id=%s): %w", id, err)
	}
	return &connection, nil
}

// AWSCredentials needs the app connection unit to decrypt the connection and assume its role.
func (c storageConnections) AWSCredentials(context.Context, string, string, string) (objectstorage.Credentials, error) {
	return objectstorage.Credentials{}, errutil.NotImplemented("External object storage is not available yet")
}
