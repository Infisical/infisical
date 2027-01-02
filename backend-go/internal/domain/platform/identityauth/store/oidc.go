package store

import (
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OIDCStore is the identity_oidc_auths table. Its retired encryptedCaCert, caCertIV and caCertTag
// columns are left as stored.
type OIDCStore = Store[models.OIDCAuth]

type oidcRow struct {
	baseRow
	DiscoveryURL           string            `db:"oidcDiscoveryUrl"`
	EncryptedCACertificate []byte            `db:"encryptedCaCertificate"`
	BoundIssuer            string            `db:"boundIssuer"`
	BoundAudiences         string            `db:"boundAudiences"`
	BoundClaims            map[string]string `db:"boundClaims"`
	ClaimMetadataMapping   map[string]string `db:"claimMetadataMapping"`
	BoundSubject           *string           `db:"boundSubject"`
	TemplateID             *uuid.UUID        `db:"templateId"`
}

func NewOIDC(conn pgtx.Conn) OIDCStore {
	own := []string{
		"oidcDiscoveryUrl", "encryptedCaCertificate", "boundIssuer", "boundAudiences",
		"boundClaims", "claimMetadataMapping", "boundSubject", "templateId",
	}
	return &methodStore[oidcRow, models.OIDCAuth]{
		own: own,
		t: table[oidcRow, models.OIDCAuth]{
			conn: conn, name: "identity_oidc_auths", label: "IdentityOidcAuth", columns: selectColumns(baseColumns, own),
			model: func(r *oidcRow) (*models.OIDCAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreOIDCAuth(&models.OIDCAuthRecord{AuthMethodConfigRecord: base, OIDCSettings: models.OIDCSettings{
					DiscoveryURL: r.DiscoveryURL, EncryptedCACertificate: r.EncryptedCACertificate,
					BoundIssuer: r.BoundIssuer, BoundAudiences: r.BoundAudiences, BoundClaims: r.BoundClaims,
					ClaimMetadataMapping: r.ClaimMetadataMapping, BoundSubject: r.BoundSubject, TemplateID: r.TemplateID,
				}}), nil
			},
		},
		args: func(a *models.OIDCAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			// A config without a mapping stores NULL, not a JSON null.
			var mapping any
			if rec.ClaimMetadataMapping != nil {
				mapping = rec.ClaimMetadataMapping
			}
			return rec.AuthMethodConfigRecord, map[string]any{
				"oidcDiscoveryUrl": rec.DiscoveryURL, "encryptedCaCertificate": rec.EncryptedCACertificate,
				"boundIssuer": rec.BoundIssuer, "boundAudiences": rec.BoundAudiences, "boundClaims": rec.BoundClaims,
				"claimMetadataMapping": mapping, "boundSubject": rec.BoundSubject, "templateId": rec.TemplateID,
			}
		},
	}
}
