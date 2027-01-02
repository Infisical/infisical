package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5/pgconn"

	cmekhandler "github.com/infisical/api/internal/domain/kms/cmek/handler"
	cmekservice "github.com/infisical/api/internal/domain/kms/cmek/service"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	kmsstore "github.com/infisical/api/internal/domain/platform/kmscore/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
)

// CmekServiceName is the customer-managed key service (*cmekservice.Service).
const CmekServiceName = "kms/cmek"

func init() {
	var handler *cmekhandler.Handler
	RegisterDomain(Domain{
		Name: CmekServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			keys := cmekKeys{w}
			svc := cmekservice.New(ctx, w.Logger, &cmekservice.Deps{
				Reader: keys, Writer: keys, Crypto: keys,
				Permission:   kmsProjectPermission{w.Services.Platform.Permission},
				Plan:         cmekPlan{w},
				JWKSCache:    w.Infra.KeyStore,
				JWKSCacheKey: keystore.PrefixCmekPublicJwks,
				JWKSCacheTTL: keystore.TTLCmekPublicJwks,
			})
			Provide(w, CmekServiceName, svc)
			handler = cmekhandler.New(svc, w.Services.Platform.AuditLog, cmekTelemetry{w}, w.Infra.Config.SiteURL)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/kms", handler.Register) },
	})
}

// cmekKeys gives the CMEK service the KMS Core key operations. KMS Core is resolved per call because
// its domain may be built after this one.
type cmekKeys struct{ w *Wiring }

func (k cmekKeys) core() *kmsservice.KmsKeys { return Resolve[*kmsservice.KmsKeys](k.w, KmsCoreKeys) }

func keyNameTaken(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return cmekservice.ErrKeyNameTaken
	}
	return err
}

func (k cmekKeys) Find(ctx context.Context, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error) {
	return k.core().Find(ctx, id)
}

func (k cmekKeys) FindPublished(ctx context.Context, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error) {
	return k.core().FindPublished(ctx, id)
}

func (k cmekKeys) FindByName(ctx context.Context, projectID, name string) (*kmsmodels.KmsKeyDetails, error) {
	notReserved := false
	found, err := k.core().FindAll(ctx, kmsstore.KeyFilter{ProjectID: &projectID, Name: &name, IsReserved: &notReserved})
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (k cmekKeys) FindNonReserved(ctx context.Context, ids []uuid.UUID) ([]*kmsmodels.KmsKeyDetails, error) {
	notReserved := false
	return k.core().FindAll(ctx, kmsstore.KeyFilter{IDs: ids, IsReserved: &notReserved})
}

func (k cmekKeys) ListProjectKeys(ctx context.Context, query cmekservice.ListQuery) ([]*kmsmodels.KmsKeyDetails, int, error) {
	return k.core().ListProjectKeys(ctx, kmsservice.ListProjectKeysInput{
		ProjectID: query.ProjectID, Offset: query.Offset, Limit: query.Limit, Descending: query.Descending, Search: query.Search,
	})
}

func (k cmekKeys) Generate(ctx context.Context, key cmekservice.NewKey) (*kmsmodels.KmsKeyDetails, error) {
	notReserved := false
	details, err := k.core().Generate(ctx, kmsservice.GenerateKeyInput{
		OrgID: key.OrgID, ProjectID: &key.ProjectID, Name: key.Name, Description: key.Description,
		Algorithm: key.Algorithm, Usage: key.KeyUsage, IsReserved: &notReserved, IsExportable: &key.IsExportable,
		HasDeleteProtection: &key.HasDeleteProtection, IsPublicKeyPublished: &key.IsPublicKeyPublished,
	})
	return details, keyNameTaken(err)
}

func (k cmekKeys) Import(ctx context.Context, key cmekservice.NewKey) (*kmsmodels.KmsKeyDetails, error) {
	details, err := k.core().Import(ctx, kmsservice.ImportKeyInput{
		OrgID: key.OrgID, ProjectID: key.ProjectID, Name: key.Name, Key: key.Material, Algorithm: key.Algorithm,
		Usage: key.KeyUsage, IsExportable: &key.IsExportable, HasDeleteProtection: &key.HasDeleteProtection,
	})
	return details, keyNameTaken(err)
}

func (k cmekKeys) Update(ctx context.Context, id uuid.UUID, changes cmekservice.KeyChanges) (*kmsmodels.KmsKeyDetails, error) {
	details, err := k.core().UpdateAttributes(ctx, id, kmsservice.KeyAttributes{
		Name: changes.Name, Description: changes.Description, SetDescription: changes.Description != nil,
		IsDisabled: changes.IsDisabled, HasDeleteProtection: changes.HasDeleteProtection,
		IsPublicKeyPublished: changes.IsPublicKeyPublished,
	})
	return details, keyNameTaken(err)
}

func (k cmekKeys) Rotate(ctx context.Context, id uuid.UUID) (int, error) {
	return k.core().Rotate(ctx, id)
}

func (k cmekKeys) Delete(ctx context.Context, id uuid.UUID) (bool, error) {
	deleted, err := k.core().Delete(ctx, id)
	return deleted != nil, err
}

func (k cmekKeys) Encrypt(ctx context.Context, id uuid.UUID, plaintext []byte) ([]byte, error) {
	return k.core().Encrypt(ctx, id, plaintext)
}

func (k cmekKeys) Decrypt(ctx context.Context, id uuid.UUID, ciphertext []byte) ([]byte, error) {
	return k.core().Decrypt(ctx, id, ciphertext)
}

func (k cmekKeys) PublicKey(ctx context.Context, id uuid.UUID) ([]byte, error) {
	return k.core().PublicKey(ctx, id)
}

func (k cmekKeys) KeyMaterial(ctx context.Context, id uuid.UUID) ([]byte, error) {
	return k.core().KeyMaterial(ctx, id)
}

func (k cmekKeys) Sign(ctx context.Context, id uuid.UUID, data []byte, algorithm kmsmodels.SigningAlgorithm, isDigest bool) ([]byte, error) {
	return k.core().Sign(ctx, id, data, algorithm, isDigest)
}

func (k cmekKeys) Verify(ctx context.Context, id uuid.UUID, data, signature []byte, algorithm kmsmodels.SigningAlgorithm, isDigest bool) (bool, error) {
	return k.core().Verify(ctx, id, data, signature, algorithm, isDigest)
}

func (k cmekKeys) GenerateMac(ctx context.Context, id uuid.UUID, data []byte) ([]byte, string, error) {
	return k.core().GenerateMac(ctx, id, data)
}

func (k cmekKeys) VerifyMac(ctx context.Context, id uuid.UUID, data, mac []byte) (bool, string, error) {
	return k.core().VerifyMac(ctx, id, data, mac)
}

func (k cmekKeys) Encapsulate(ctx context.Context, id uuid.UUID) ([]byte, []byte, string, error) {
	return k.core().Encapsulate(ctx, id)
}

func (k cmekKeys) Decapsulate(ctx context.Context, id uuid.UUID, ciphertext []byte) ([]byte, string, error) {
	return k.core().Decapsulate(ctx, id, ciphertext)
}

func (k cmekKeys) WrapKey(ctx context.Context, id uuid.UUID, plaintext []byte) ([]byte, string, error) {
	return k.core().WrapKey(ctx, id, plaintext)
}

func (k cmekKeys) UnwrapKey(ctx context.Context, id uuid.UUID, wrappedKey []byte) ([]byte, string, error) {
	return k.core().UnwrapKey(ctx, id, wrappedKey)
}

// kmsProjectPermission ports the kms-permission service: the actor's permission in a project of type
// KMS. A project of another type is refused with "Operations of type kms are not allowed."
type kmsProjectPermission struct{ permission *permission.Service }

func (p kmsProjectPermission) KmsPermission(ctx context.Context, actor *auth.Identity, projectID string) (cmekservice.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeKMS,
	})
	if err != nil {
		return nil, err
	}
	return cmekAbility{result.Permission.Ability}, nil
}

type cmekAbility struct{ ability *gocasl.Ability }

var cmekActions = map[cmekservice.Action]gocasl.ActionFor[project.CmekSubject]{
	cmekservice.ActionRead:             project.CmekActionRead,
	cmekservice.ActionCreate:           project.CmekActionCreate,
	cmekservice.ActionEdit:             project.CmekActionEdit,
	cmekservice.ActionDelete:           project.CmekActionDelete,
	cmekservice.ActionEncrypt:          project.CmekActionEncrypt,
	cmekservice.ActionDecrypt:          project.CmekActionDecrypt,
	cmekservice.ActionSign:             project.CmekActionSign,
	cmekservice.ActionVerify:           project.CmekActionVerify,
	cmekservice.ActionGenerateMac:      project.CmekActionGenerateMac,
	cmekservice.ActionVerifyMac:        project.CmekActionVerifyMac,
	cmekservice.ActionEncapsulate:      project.CmekActionEncapsulate,
	cmekservice.ActionDecapsulate:      project.CmekActionDecapsulate,
	cmekservice.ActionRotate:           project.CmekActionRotate,
	cmekservice.ActionExportPrivateKey: project.CmekActionExportPrivKey,
	cmekservice.ActionPublishPublicKey: project.CmekActionPublishPubKey,
}

func (a cmekAbility) Can(action cmekservice.Action) bool {
	casl, known := cmekActions[action]
	return known && gocasl.Can(a.ability, casl, project.CmekSubject{})
}

type cmekPlan struct{ w *Wiring }

func (p cmekPlan) HasKmsPqc(ctx context.Context, orgID uuid.UUID) (bool, error) {
	plan := Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID.String())
	return plan.Has(licensemodels.FeatureKmsPqc), nil
}

type cmekTelemetry struct{ w *Wiring }

func (t cmekTelemetry) Record(ctx context.Context, event string, properties map[string]any) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.Event(event), DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: properties,
	})
}
