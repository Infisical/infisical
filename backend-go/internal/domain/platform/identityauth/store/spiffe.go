package store

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// SPIFFEStore is the identity_spiffe_auths table, which has no accessTokenPeriod column.
type SPIFFEStore interface {
	Store[models.SPIFFEAuth]
	// UpdateCachedBundle stores a freshly fetched remote bundle. It is not a config change: a
	// login caches the bundle outside any transaction. It does change the row version, so an
	// edit that read the config before it is refused as stale and can be retried.
	UpdateCachedBundle(ctx context.Context, id uuid.UUID, encryptedBundle []byte, refreshedAt time.Time) error
}

type spiffeRow struct {
	baseRow
	TrustDomain                   string     `db:"trustDomain"`
	AllowedSPIFFEIDs              string     `db:"allowedSpiffeIds"`
	AllowedAudiences              string     `db:"allowedAudiences"`
	ConfigurationType             string     `db:"configurationType"`
	EncryptedCABundleJWKS         []byte     `db:"encryptedCaBundleJwks"`
	BundleEndpointURL             *string    `db:"bundleEndpointUrl"`
	EncryptedBundleEndpointCACert []byte     `db:"encryptedBundleEndpointCaCert"`
	EncryptedCachedBundleJWKS     []byte     `db:"encryptedCachedBundleJwks"`
	CachedBundleLastRefreshedAt   *time.Time `db:"cachedBundleLastRefreshedAt"`
	BundleRefreshHintSeconds      int        `db:"bundleRefreshHintSeconds"`
}

type spiffeStore struct {
	methodStore[spiffeRow, models.SPIFFEAuth]
}

func NewSPIFFE(conn pgtx.Conn) SPIFFEStore {
	own := []string{
		"trustDomain", "allowedSpiffeIds", "allowedAudiences", "configurationType", "encryptedCaBundleJwks",
		"bundleEndpointUrl", "encryptedBundleEndpointCaCert", "encryptedCachedBundleJwks",
		"cachedBundleLastRefreshedAt", "bundleRefreshHintSeconds",
	}
	return &spiffeStore{methodStore[spiffeRow, models.SPIFFEAuth]{
		own: own, noPeriod: true,
		t: table[spiffeRow, models.SPIFFEAuth]{
			conn: conn, name: "identity_spiffe_auths", label: "IdentitySpiffeAuth", columns: selectColumns(baseColumnsNoPeriod, own),
			model: func(r *spiffeRow) (*models.SPIFFEAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreSPIFFEAuth(&models.SPIFFEAuthRecord{AuthMethodRecord: base, SPIFFESettings: models.SPIFFESettings{
					TrustDomain: r.TrustDomain, AllowedSPIFFEIDs: r.AllowedSPIFFEIDs, AllowedAudiences: r.AllowedAudiences,
					ConfigurationType: r.ConfigurationType, EncryptedCABundleJWKS: r.EncryptedCABundleJWKS,
					BundleEndpointURL: r.BundleEndpointURL, EncryptedBundleEndpointCACert: r.EncryptedBundleEndpointCACert,
					EncryptedCachedBundleJWKS: r.EncryptedCachedBundleJWKS, CachedBundleLastRefreshedAt: r.CachedBundleLastRefreshedAt,
					BundleRefreshHintSeconds: r.BundleRefreshHintSeconds,
				}}), nil
			},
		},
		args: func(a *models.SPIFFEAuth) (mi.AuthMethodRecord, map[string]any) {
			rec := a.Record()
			return rec.AuthMethodRecord, map[string]any{
				"trustDomain": rec.TrustDomain, "allowedSpiffeIds": rec.AllowedSPIFFEIDs, "allowedAudiences": rec.AllowedAudiences,
				"configurationType": rec.ConfigurationType, "encryptedCaBundleJwks": rec.EncryptedCABundleJWKS,
				"bundleEndpointUrl": rec.BundleEndpointURL, "encryptedBundleEndpointCaCert": rec.EncryptedBundleEndpointCACert,
				"encryptedCachedBundleJwks": rec.EncryptedCachedBundleJWKS, "cachedBundleLastRefreshedAt": rec.CachedBundleLastRefreshedAt,
				"bundleRefreshHintSeconds": rec.BundleRefreshHintSeconds,
			}
		},
	}}
}

func (s *spiffeStore) UpdateCachedBundle(ctx context.Context, id uuid.UUID, encryptedBundle []byte, refreshedAt time.Time) error {
	_, err := s.t.conn.Writer().Exec(ctx,
		`UPDATE identity_spiffe_auths SET "encryptedCachedBundleJwks" = @bundle, "cachedBundleLastRefreshedAt" = @refreshedAt WHERE id = @id`,
		pgx.NamedArgs{"id": id, "bundle": encryptedBundle, "refreshedAt": refreshedAt})
	if err != nil {
		return s.t.dbErr("UpdateCachedBundle", err)
	}
	return nil
}
