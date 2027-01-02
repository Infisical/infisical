package server

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	rotationhandler "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/handler"
	rotationmodels "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	rotationservice "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/service"
	rotationstore "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/services/kms"
)

const secretRotationServiceName = "secretsmanager/secretrotation"

func init() {
	var handler *rotationhandler.Handler
	RegisterDomain(Domain{
		Name: secretRotationServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := rotationservice.New(ctx, w.Logger, &rotationservice.Deps{
				Store:       rotationstore.NewPostgres(conn),
				Runner:      pgtx.NewRunner(w.Infra.DB, rotationstore.NewPostgres),
				Permissions: rotationPermissions{w: w, conn: conn},
				License:     rotationLicense{w},
				Cipher:      rotationCipher{w.Services.Platform.KMS},
				Folders:     rotationFolders{db: w.Infra.DB},
				Alerts:      rotationAlerts{w},
				Secrets:     rotationSecrets{cache: secretCache{db: w.Infra.DB, keyStore: w.Infra.KeyStore}},
				Providers:   rotationProviders{},
				Clock: rotationmodels.Clock{
					Now: nil, DevelopmentMode: w.Infra.Config.IsRotationDevelopmentMode, TestMode: w.Infra.Config.IsTestMode,
				},
			})
			Provide(w, secretRotationServiceName, svc)
			handler = rotationhandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/secret-rotations", handler.Register)
		},
	})
}

// rotationPermissions is getSecretsPermission for actors without folder grants.
// TODO(port): secrets — evaluate folder grants through the secrets permission service.
type rotationPermissions struct {
	w    *Wiring
	conn pgtx.Conn
}

func (p rotationPermissions) SecretsPermission(ctx context.Context, actor *auth.Identity, projectID string) (rotationservice.Ability, error) {
	result, err := p.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ProjectID: projectID, ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	builtInAdmin := false
	for _, membership := range result.Memberships {
		for _, role := range membership.Roles {
			builtInAdmin = builtInAdmin || role.Role == "admin"
		}
	}
	if !builtInAdmin {
		var hasFolderGrants bool
		err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM additional_privileges WHERE "projectId"=@project
			AND "folderId" IS NOT NULL AND
			(("actorUserId"=@actor AND @isUser) OR ("actorIdentityId"=@actor AND NOT @isUser)))`,
			pgx.NamedArgs{"project": projectID, "actor": actor.ActorID, "isUser": actor.Actor == auth.ActorTypeUser}).Scan(&hasFolderGrants)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to check secret folder grants").WithErr(err)
		}
		if hasFolderGrants {
			return nil, errutil.NotImplemented("Secret rotation permissions with folder grants require Secrets")
		}
	}
	return result.Permission.Rules, nil
}

type rotationLicense struct{ w *Wiring }

func (l rotationLicense) HasSecretRotation(ctx context.Context, orgID uuid.UUID) bool {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID.String()).Has(licensemodels.FeatureSecretRotation)
}

type rotationCipher struct{ kms *kms.Service }

func (c rotationCipher) Encrypt(ctx context.Context, projectID string, plaintext []byte) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Encrypt(plaintext)
}

func (c rotationCipher) Decrypt(ctx context.Context, projectID string, ciphertext []byte) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Decrypt(ciphertext)
}

// TODO(port): secret-folder — use the folder service once it is on the new layout.
type rotationFolders struct{ db pg.DB }

func (f rotationFolders) FindByPath(ctx context.Context, projectID, environment, secretPath string) (*rotationmodels.Location, error) {
	folderID, ok, err := proxiedFolders(f).FindByPath(ctx, projectID, environment, secretPath)
	if err != nil || !ok {
		return nil, err
	}
	loc := rotationmodels.Location{ProjectID: projectID, FolderPath: "/" + strings.Trim(secretPath, "/")}
	err = f.db.Replica().QueryRow(ctx, `
		SELECT f.id, e.id, e.slug, e.name FROM secret_folders f JOIN project_environments e ON e.id = f."envId"
		WHERE f.id = @folderId`, pgx.NamedArgs{"folderId": folderID}).Scan(&loc.FolderID, &loc.EnvID, &loc.EnvSlug, &loc.EnvName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("rotationFolders.FindByPath: %w", err)
	}
	return &loc, nil
}

type rotationAlerts struct{ w *Wiring }

func (a rotationAlerts) DeleteForRotations(ctx context.Context, tx *pgtx.Tx, rotationIDs []uuid.UUID) error {
	ids := make([]string, len(rotationIDs))
	for i, id := range rotationIDs {
		ids[i] = id.String()
	}
	_, err := Resolve[*alertservice.Service](a.w, AlertingServiceName).DeleteForResources(ctx, tx, alertstore.Selector{
		ResourceType: "secret.rotation", ResourceIDs: ids,
	})
	return err
}

// TODO(port): secrets-crud — write rotation secrets through the secrets service (fnSecretBulkInsert,
// fnSecretBulkUpdate, fnSecretBulkDelete: blind indexes, versions, folder commits, the secret sync queue).
type rotationSecrets struct{ cache secretCache }

var errRotationSecretsUnsupported = errutil.NotImplemented("Writing the secrets of a secret rotation is not supported in this version")

func (rotationSecrets) ConflictingKeys(context.Context, *pgtx.Tx, uuid.UUID, []string) ([]string, error) {
	return nil, errRotationSecretsUnsupported
}

func (rotationSecrets) Insert(context.Context, *pgtx.Tx, rotationservice.SecretsWrite) ([]uuid.UUID, error) {
	return nil, errRotationSecretsUnsupported
}

func (rotationSecrets) UpdateValues(context.Context, *pgtx.Tx, rotationservice.SecretsWrite) error {
	return errRotationSecretsUnsupported
}

func (rotationSecrets) Rename(context.Context, *pgtx.Tx, rotationservice.SecretsRename) error {
	return errRotationSecretsUnsupported
}

func (rotationSecrets) Move(context.Context, *pgtx.Tx, rotationservice.SecretsMove) error {
	return errRotationSecretsUnsupported
}

func (rotationSecrets) DeleteShared(context.Context, *pgtx.Tx, rotationmodels.Location, []string) error {
	return errRotationSecretsUnsupported
}

func (s rotationSecrets) AfterChange(ctx context.Context, _ uuid.UUID, loc rotationmodels.Location) error {
	return s.cache.InvalidateProject(ctx, loc.ProjectID)
}

// TODO(port): secret-rotation — provider clients (SQL, Redis, MongoDB, LDAP, AWS, Azure, GCP, Unix/Linux).
type rotationProviders struct{}

func rotationProviderUnsupported(t rotationmodels.Type) error {
	return errutil.NotImplemented("%s Rotation is not supported in this version", t.Name())
}

func (rotationProviders) Issue(_ context.Context, t *rotationservice.Target, _ json.RawMessage) (json.RawMessage, error) {
	return nil, rotationProviderUnsupported(t.Type)
}

func (rotationProviders) Rotate(_ context.Context, t *rotationservice.Target, _, _ json.RawMessage) (json.RawMessage, error) {
	return nil, rotationProviderUnsupported(t.Type)
}

func (rotationProviders) Revoke(_ context.Context, t *rotationservice.Target, _ []json.RawMessage) error {
	return rotationProviderUnsupported(t.Type)
}

func (rotationProviders) Check(_ context.Context, t *rotationservice.Target, _ json.RawMessage) error {
	return rotationProviderUnsupported(t.Type)
}

func (rotationProviders) SecretsPayload(t *rotationservice.Target, _ json.RawMessage) ([]rotationservice.SecretValue, error) {
	return nil, rotationProviderUnsupported(t.Type)
}
