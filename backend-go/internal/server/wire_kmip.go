package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5/pgconn"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	kmiphandler "github.com/infisical/api/internal/domain/kms/kmip/handler"
	kmipservice "github.com/infisical/api/internal/domain/kms/kmip/service"
	kmipstore "github.com/infisical/api/internal/domain/kms/kmip/store"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	kmsstore "github.com/infisical/api/internal/domain/platform/kmscore/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// KmipServiceName is the KMIP service (*kmipservice.Service): clients, certificates and operations.
const KmipServiceName = "kms/kmip"

func init() {
	var handler *kmiphandler.Handler
	RegisterDomain(Domain{
		Name: KmipServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			metrics, err := newKmipMetrics(w.Infra.Config.OTELDropHighCardinalityMeters)
			if err != nil {
				return err
			}
			fips := w.Infra.Config.FipsEnabled
			svc := kmipservice.New(ctx, w.Logger, &kmipservice.Deps{
				Store: kmipstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) kmipservice.Stores {
					return kmipservice.Stores{Kmip: kmipstore.NewPostgres(conn)}
				}),
				ProjectPermission: kmipProjectPermission{w.Services.Platform.Permission},
				OrgPermission:     kmipOrgPermission{kmipOrgRules{orgAuditLogRules{w.Services.Platform.Permission}}},
				License:           kmipLicense{w},
				OrgCiphers:        kmipOrgCiphers{w},
				Keys:              kmipKeys{w},
				Metrics:           metrics,
				FIPS:              func() bool { return fips },
			})
			Provide(w, KmipServiceName, svc)
			handler = kmiphandler.New(svc, w.Services.Platform.AuditLog, cmekTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/kmip", handler.Register)
			w.Router.Route("/api/v1/kmip/spec", handler.RegisterSpec)
		},
	})
}

// kmipProjectPermission checks the "kmip" subject of the actor's permission in a KMS project.
type kmipProjectPermission struct{ permission *permission.Service }

var kmipActions = map[kmipservice.Action]gocasl.ActionFor[project.KmipSubject]{
	kmipservice.ActionCreateClients:              project.KmipActionCreateClients,
	kmipservice.ActionUpdateClients:              project.KmipActionUpdateClients,
	kmipservice.ActionDeleteClients:              project.KmipActionDeleteClients,
	kmipservice.ActionReadClients:                project.KmipActionReadClients,
	kmipservice.ActionGenerateClientCertificates: project.KmipActionGenerateCerts,
}

func (p kmipProjectPermission) AssertKmip(ctx context.Context, actor *auth.Identity, projectID string, action kmipservice.Action) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeKMS,
	})
	if err != nil {
		return err
	}
	casl, known := kmipActions[action]
	if !known || !gocasl.Can(result.Permission.Ability, casl, project.KmipSubject{}) {
		return errutil.PermissionDenied(string(action), project.SubKmip, nil)
	}
	return nil
}

// kmipOrgPermission checks the deprecated organization "proxy" action on "kmip" that legacy
// machine-identity KMIP servers need.
// TODO(port): org-permission. Replace with the organization permission service once it is ported.
type kmipOrgPermission struct{ rules kmipOrgRules }

func (p kmipOrgPermission) AssertKmipProxy(ctx context.Context, actor *auth.Identity) error {
	return p.rules.assert(ctx, actor, "proxy", "kmip")
}

type kmipLicense struct{ w *Wiring }

func (l kmipLicense) HasKmip(ctx context.Context, orgID uuid.UUID) bool {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID.String()).Has(licensemodels.FeatureKmip)
}

type kmipOrgCiphers struct{ w *Wiring }

func (c kmipOrgCiphers) OrganizationCipher(ctx context.Context, orgID uuid.UUID) (kmipservice.Cipher, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).OrganizationCipher(ctx, orgID)
}

// kmipKeys gives the KMIP operations the KMS Core keys of a project. KMS Core is resolved per call
// because its domain may be built after this one.
type kmipKeys struct{ w *Wiring }

func (k kmipKeys) core() *kmsservice.KmsKeys { return Resolve[*kmsservice.KmsKeys](k.w, KmsCoreKeys) }

func (k kmipKeys) Generate(ctx context.Context, orgID uuid.UUID, projectID, algorithm string) (*kmsmodels.KmsKeyDetails, error) {
	notReserved := false
	return k.core().Generate(ctx, kmsservice.GenerateKeyInput{
		OrgID: orgID, ProjectID: &projectID, Algorithm: algorithm, IsReserved: &notReserved,
	})
}

func (k kmipKeys) Import(ctx context.Context, key kmipservice.ImportedKey) (*kmsmodels.KmsKeyDetails, error) {
	details, err := k.core().Import(ctx, kmsservice.ImportKeyInput{
		OrgID: key.OrgID, ProjectID: key.ProjectID, Name: key.Name, Key: key.Material, Algorithm: key.Algorithm,
		Usage: kmsmodels.KeyUsageEncryptDecrypt, KmipMetadata: key.KmipMetadata,
	})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, kmipservice.ErrKeyNameTaken
	}
	return details, err
}

func (k kmipKeys) FindInProject(ctx context.Context, projectID string, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error) {
	usage := kmsmodels.KeyUsageEncryptDecrypt
	found, err := k.core().FindAll(ctx, kmsstore.KeyFilter{ID: &id, ProjectID: &projectID, KeyUsage: &usage})
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (k kmipKeys) ListNonReserved(ctx context.Context, projectID string) ([]*kmsmodels.KmsKeyDetails, error) {
	usage, notReserved := kmsmodels.KeyUsageEncryptDecrypt, false
	return k.core().FindAll(ctx, kmsstore.KeyFilter{ProjectID: &projectID, KeyUsage: &usage, IsReserved: &notReserved})
}

func (k kmipKeys) KeyMaterial(ctx context.Context, id uuid.UUID) ([]byte, error) {
	return k.core().KeyMaterial(ctx, id)
}

func (k kmipKeys) Disable(ctx context.Context, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error) {
	disabled := true
	return k.core().UpdateAttributes(ctx, id, kmsservice.KeyAttributes{IsDisabled: &disabled})
}

func (k kmipKeys) Delete(ctx context.Context, id uuid.UUID) (bool, error) {
	deleted, err := k.core().Delete(ctx, id)
	return deleted != nil, err
}

// kmipMetrics counts KMIP operations. Every attribute is high-cardinality, so nothing is recorded
// when the instance drops high-cardinality meters.
type kmipMetrics struct {
	operations metric.Int64Counter
	disabled   bool
}

func newKmipMetrics(dropHighCardinality bool) (*kmipMetrics, error) {
	// The global MeterProvider delegates to the SDK one the otel domain installs in its Build.
	counter, err := otel.GetMeterProvider().Meter("Infisical").Int64Counter("infisical.kmip.operation.count",
		metric.WithDescription("Number of KMIP operations performed"), metric.WithUnit("{operation}"))
	if err != nil {
		return nil, err
	}
	return &kmipMetrics{operations: counter, disabled: dropHighCardinality}, nil
}

func (m *kmipMetrics) RecordKmipOperation(ctx context.Context, op kmipservice.OperationMetric) {
	if m.disabled {
		return
	}
	attributes := []attribute.KeyValue{
		attribute.String("infisical.kmip.operation.type", string(op.Type)),
		attribute.String("infisical.organization.id", op.OrgID.String()),
		attribute.String("infisical.project.id", op.ProjectID),
		attribute.String("infisical.kmip.client.id", op.ClientID.String()),
	}
	if op.ObjectID != "" {
		attributes = append(attributes, attribute.String("infisical.kmip.object.id", op.ObjectID))
	}
	if op.ObjectName != "" {
		attributes = append(attributes, attribute.String("infisical.kmip.object.name", op.ObjectName))
	}
	attributes = append(attributes, kmipRequestAttributes(ctx)...)
	m.operations.Add(ctx, 1, metric.WithAttributes(attributes...))
}

// kmipRequestAttributes are the attributes the TS metric reads from the request context: the
// authenticated machine identity, the user agent and the client address.
func kmipRequestAttributes(ctx context.Context) []attribute.KeyValue {
	var attributes []attribute.KeyValue
	if identity, err := auth.IdentityFromContext(ctx); err == nil && identity.IdentityAuthInfo != nil {
		if identity.IdentityAuthInfo.IdentityID != uuid.Nil {
			attributes = append(attributes, attribute.String("infisical.identity.id", identity.IdentityAuthInfo.IdentityID.String()))
		}
		if identity.IdentityAuthInfo.IdentityName != "" {
			attributes = append(attributes, attribute.String("infisical.identity.name", identity.IdentityAuthInfo.IdentityName))
		}
	}
	if info := auth.HTTPInfoFromContext(ctx); info != nil {
		if info.UserAgent != "" {
			attributes = append(attributes, attribute.String("user_agent.original", info.UserAgent))
		}
		if info.IPAddress != "" {
			attributes = append(attributes, attribute.String("client.address", info.IPAddress))
		}
	}
	return attributes
}
