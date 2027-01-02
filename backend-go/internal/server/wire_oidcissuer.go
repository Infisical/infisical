package server

import (
	"context"
	"time"

	"github.com/google/uuid"

	oidcissuerhandler "github.com/infisical/api/internal/domain/kms/oidcissuer/handler"
	oidcissuermodels "github.com/infisical/api/internal/domain/kms/oidcissuer/models"
	oidcissuerservice "github.com/infisical/api/internal/domain/kms/oidcissuer/service"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	kmsstore "github.com/infisical/api/internal/domain/platform/kmscore/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/keystore"
)

// OidcIssuerServiceName is the per-organization OIDC issuer (*oidcissuerservice.Service); app
// connections resolve it to sign federation tokens.
const OidcIssuerServiceName = "kms/oidcissuer"

func init() {
	var handler *oidcissuerhandler.Handler
	RegisterDomain(Domain{
		Name: OidcIssuerServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := oidcissuerservice.New(ctx, w.Logger, &oidcissuerservice.Deps{
				Keys:    oidcIssuerKeys{w},
				Cache:   w.Infra.KeyStore,
				Locks:   oidcIssuerLocks{w.Infra.KeyStore},
				Audit:   oidcIssuerAudit{w.Services.Platform.AuditLog},
				SiteURL: w.Infra.Config.SiteURL,
			})
			Provide(w, OidcIssuerServiceName, svc)
			handler = oidcissuerhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/oidc-issuer", handler.Register) },
	})
}

// oidcIssuerKeys gives the issuer its reserved signing keys in KMS Core, resolved per call because
// KMS Core may be built after this domain.
type oidcIssuerKeys struct{ w *Wiring }

func (k oidcIssuerKeys) core() *kmsservice.KmsKeys {
	return Resolve[*kmsservice.KmsKeys](k.w, KmsCoreKeys)
}

func (k oidcIssuerKeys) ListReservedSigningKeys(ctx context.Context, orgID uuid.UUID) ([]oidcissuermodels.Key, error) {
	reserved, usage := true, kmsmodels.KeyUsageSignVerify
	found, err := k.core().FindAll(ctx, kmsstore.KeyFilter{OrgID: &orgID, NoProject: true, IsReserved: &reserved, KeyUsage: &usage})
	if err != nil {
		return nil, err
	}
	keys := make([]oidcissuermodels.Key, 0, len(found))
	for _, key := range found {
		keys = append(keys, oidcissuermodels.Key{ID: key.ID, Name: key.Name, CreatedAt: key.CreatedAt})
	}
	return keys, nil
}

func (k oidcIssuerKeys) GenerateSigningKey(ctx context.Context, orgID uuid.UUID, name string) (oidcissuermodels.Key, error) {
	reserved, exportable := true, false
	key, err := k.core().Generate(ctx, kmsservice.GenerateKeyInput{
		OrgID: orgID, Name: name, Usage: kmsmodels.KeyUsageSignVerify, Algorithm: kmsmodels.AlgorithmRSA4096,
		IsReserved: &reserved, IsExportable: &exportable,
	})
	if err != nil {
		return oidcissuermodels.Key{}, err
	}
	return oidcissuermodels.Key{ID: key.ID, Name: key.Name, CreatedAt: key.CreatedAt}, nil
}

func (k oidcIssuerKeys) DeleteKeys(ctx context.Context, ids []uuid.UUID) error {
	_, err := k.core().DeleteMany(ctx, ids)
	return err
}

func (k oidcIssuerKeys) PublicKey(ctx context.Context, id uuid.UUID) ([]byte, error) {
	return k.core().PublicKey(ctx, id)
}

func (k oidcIssuerKeys) SignRS256(ctx context.Context, id uuid.UUID, data []byte) ([]byte, error) {
	return k.core().Sign(ctx, id, data, kmsmodels.SigningRSASSAPKCS1V15SHA256, false)
}

type oidcIssuerLocks struct{ keyStore keystore.KeyStore }

type oidcIssuerLock struct{ lock *keystore.Lock }

func (l *oidcIssuerLock) Extend(ctx context.Context, ttl time.Duration) error {
	renewed, err := l.lock.Extend(ctx, ttl)
	if err != nil {
		return err
	}
	l.lock = renewed
	return nil
}

func (l *oidcIssuerLock) Release(ctx context.Context) error { return l.lock.Release(ctx) }

func (l oidcIssuerLocks) AcquireRotationLock(ctx context.Context, orgID uuid.UUID, ttl time.Duration, wait bool) (oidcissuerservice.RotationLock, error) {
	settings := &keystore.LockSettings{NoRetry: true}
	if wait {
		settings = &keystore.LockSettings{RetryCount: 20, RetryDelay: 500 * time.Millisecond}
	}
	lock, err := l.keyStore.AcquireLock(ctx, []string{keystore.PrefixOidcIssuerKeyRotationLock(orgID.String())}, ttl, settings)
	if err != nil {
		return nil, err
	}
	return &oidcIssuerLock{lock}, nil
}

type oidcIssuerAudit struct{ audit *auditlog.Service }

func (a oidcIssuerAudit) RecordTokenIssued(ctx context.Context, issued oidcissuerservice.IssuedToken) error {
	return a.audit.CreateAuditLog(ctx, &auditlog.CreateAuditLogDTO{
		OrgID: &issued.OrgID, ProjectID: issued.ProjectID, Actor: auditlog.PlatformActor(),
		Event: auditlog.Event{
			Type: auditlog.EventTypeIssueOidcToken,
			Metadata: auditlog.IssueOidcTokenEventMetadata{
				ConnectionID: issued.ConnectionID, ConnectionName: issued.ConnectionName, Audience: issued.Audience,
			},
		},
	})
}
