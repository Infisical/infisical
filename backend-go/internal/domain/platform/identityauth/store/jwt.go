package store

import (
	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// JWTStore is the identity_jwt_auths table.
type JWTStore = Store[models.JWTAuth]

type jwtRow struct {
	baseRow
	ConfigurationType   string            `db:"configurationType"`
	JWKSURL             string            `db:"jwksUrl"`
	EncryptedJWKSCACert []byte            `db:"encryptedJwksCaCert"`
	EncryptedPublicKeys []byte            `db:"encryptedPublicKeys"`
	BoundIssuer         string            `db:"boundIssuer"`
	BoundAudiences      string            `db:"boundAudiences"`
	BoundClaims         map[string]string `db:"boundClaims"`
	BoundSubject        string            `db:"boundSubject"`
}

func NewJWT(conn pgtx.Conn) JWTStore {
	own := []string{
		"configurationType", "jwksUrl", "encryptedJwksCaCert", "encryptedPublicKeys",
		"boundIssuer", "boundAudiences", "boundClaims", "boundSubject",
	}
	return &methodStore[jwtRow, models.JWTAuth]{
		own: own,
		t: table[jwtRow, models.JWTAuth]{
			conn: conn, name: "identity_jwt_auths", label: "IdentityJwtAuth", columns: selectColumns(baseColumns, own),
			model: func(r *jwtRow) (*models.JWTAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreJWTAuth(&models.JWTAuthRecord{AuthMethodConfigRecord: base, JWTSettings: models.JWTSettings{
					ConfigurationType: r.ConfigurationType, JWKSURL: r.JWKSURL,
					EncryptedJWKSCACert: r.EncryptedJWKSCACert, EncryptedPublicKeys: r.EncryptedPublicKeys,
					BoundIssuer: r.BoundIssuer, BoundAudiences: r.BoundAudiences, BoundClaims: r.BoundClaims, BoundSubject: r.BoundSubject,
				}}), nil
			},
		},
		args: func(a *models.JWTAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			return rec.AuthMethodConfigRecord, map[string]any{
				"configurationType": rec.ConfigurationType, "jwksUrl": rec.JWKSURL,
				"encryptedJwksCaCert": rec.EncryptedJWKSCACert, "encryptedPublicKeys": rec.EncryptedPublicKeys,
				"boundIssuer": rec.BoundIssuer, "boundAudiences": rec.BoundAudiences, "boundClaims": rec.BoundClaims, "boundSubject": rec.BoundSubject,
			}
		},
	}
}
