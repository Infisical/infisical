package server

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/objectstorage"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/services/kms"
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
				Logger:  w.Logger,
				Default: defaultStorage,
				Connections: storageConnections{
					db:  w.Infra.DB,
					kms: w.Services.Platform.KMS,
					aws: &objectstorage.AWSCredentialSource{
						Logger: w.Logger,
						// TODO(port): instance-config. The admin console can override these two; only the environment is read here.
						AccessKeyID:     cfg.InfAppConnectionAWSAccessKeyID,
						SecretAccessKey: cfg.InfAppConnectionAWSSecretAccessKey,
						UseFIPSEndpoint: cfg.FipsEnabled,
						HTTP:            policy.HTTPClient(objectStorageHTTPTimeout),
					},
				},
				Counter:    w.Infra.KeyStore,
				OpenBucket: objectstorage.OpenS3Bucket(objectstorage.S3Options{UseFIPSEndpoint: cfg.FipsEnabled, Endpoint: ""}),
				IsCloud:    cfg.IsCloud,
				SiteURL:    cfg.SiteURL,
				HTTP:       policy.HTTPClient(objectStorageHTTPTimeout),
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

// storageConnections reads and decrypts app connections for external buckets.
// TODO(port): app-connections. Replace with that unit's connection access service once it lands.
type storageConnections struct {
	db  pg.DB
	kms *kms.Service
	aws *objectstorage.AWSCredentialSource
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

func (c storageConnections) AWSCredentials(ctx context.Context, id, region, projectType string) (objectstorage.Credentials, error) {
	var (
		connection objectstorage.AWSConnection
		projectID  *string
		encrypted  []byte
	)
	err := c.db.Replica().QueryRow(ctx,
		`SELECT "orgId"::text, "projectId", "method", "version", "encryptedCredentials"
		 FROM "app_connections" WHERE "id"::text = @id`,
		pgx.NamedArgs{"id": id},
	).Scan(&connection.OrgID, &projectID, &connection.Method, &connection.Version, &encrypted)
	if errors.Is(err, pgx.ErrNoRows) {
		return objectstorage.Credentials{}, objectstorage.ErrConnectionGone
	}
	if err != nil {
		return objectstorage.Credentials{}, fmt.Errorf("storageConnections.AWSCredentials(id=%s): %w", id, err)
	}
	if projectID != nil {
		connection.ProjectID = *projectID
	}

	plaintext, err := c.decrypt(ctx, &connection, encrypted)
	if err != nil {
		return objectstorage.Credentials{}, fmt.Errorf("storageConnections.AWSCredentials(id=%s): %w", id, err)
	}
	if err := connection.SetCredentialsJSON(plaintext); err != nil {
		return objectstorage.Credentials{}, err
	}
	return c.aws.Credentials(ctx, &connection, region, projectType)
}

// decrypt uses the data key of the project the connection lives in, or of its org.
func (c storageConnections) decrypt(ctx context.Context, connection *objectstorage.AWSConnection, encrypted []byte) ([]byte, error) {
	var (
		cipher *kms.CipherPair
		err    error
	)
	if connection.ProjectID != "" {
		cipher, err = c.kms.CreateCipherPairWithProjectDataKey(ctx, connection.ProjectID)
	} else {
		var orgID uuid.UUID
		if orgID, err = uuid.Parse(connection.OrgID); err == nil {
			cipher, err = c.kms.CreateCipherPairWithOrgDataKey(ctx, orgID)
		}
	}
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(encrypted)
}
