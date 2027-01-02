package store

import (
	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// TLSCertStore is the identity_tls_cert_auths table, which has no accessTokenPeriod column.
type TLSCertStore = Store[models.TLSCertAuth]

type tlsCertRow struct {
	baseRow
	EncryptedCACertificate []byte  `db:"encryptedCaCertificate"`
	AllowedCommonNames     *string `db:"allowedCommonNames"`
	// AllowedSubjectAltNames is a JSON array held in a text column.
	AllowedSubjectAltNames *string `db:"allowedSubjectAltNames"`
	VerifyChain            bool    `db:"verifyClientCertificateChain"`
	BindTokenToCertificate bool    `db:"bindAccessTokenToCertificate"`
}

func NewTLSCert(conn pgtx.Conn) TLSCertStore {
	own := []string{
		"encryptedCaCertificate", "allowedCommonNames", "allowedSubjectAltNames",
		"verifyClientCertificateChain", "bindAccessTokenToCertificate",
	}
	return &methodStore[tlsCertRow, models.TLSCertAuth]{
		own: own, noPeriod: true,
		t: table[tlsCertRow, models.TLSCertAuth]{
			conn: conn, name: "identity_tls_cert_auths", label: "IdentityTlsCertAuth", columns: selectColumns(baseColumnsNoPeriod, own),
			model: func(r *tlsCertRow) (*models.TLSCertAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreTLSCertAuth(&models.TLSCertAuthRecord{AuthMethodConfigRecord: base, TLSCertSettings: models.TLSCertSettings{
					EncryptedCACertificate: r.EncryptedCACertificate, AllowedCommonNames: r.AllowedCommonNames,
					AllowedSubjectAltNames: models.ParseAllowedSubjectAltNames(r.AllowedSubjectAltNames),
					VerifyChain:            r.VerifyChain, BindTokenToCertificate: r.BindTokenToCertificate,
				}}), nil
			},
		},
		args: func(a *models.TLSCertAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			return rec.AuthMethodConfigRecord, map[string]any{
				"encryptedCaCertificate": rec.EncryptedCACertificate, "allowedCommonNames": rec.AllowedCommonNames,
				"allowedSubjectAltNames":       models.SerializeAllowedSubjectAltNames(rec.AllowedSubjectAltNames),
				"verifyClientCertificateChain": rec.VerifyChain, "bindAccessTokenToCertificate": rec.BindTokenToCertificate,
			}
		},
	}
}
