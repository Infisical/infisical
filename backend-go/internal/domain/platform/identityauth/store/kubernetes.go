package store

import (
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// KubernetesStore is the identity_kubernetes_auths table. The retired columns the reviewer JWT and
// CA certificate were once stored in are left as stored.
type KubernetesStore = Store[models.KubernetesAuth]

type kubernetesRow struct {
	baseRow
	KubernetesHost            *string    `db:"kubernetesHost"`
	TokenReviewMode           string     `db:"tokenReviewMode"`
	AllowedNamespaces         string     `db:"allowedNamespaces"`
	AllowedNames              string     `db:"allowedNames"`
	AllowedAudience           string     `db:"allowedAudience"`
	EncryptedTokenReviewerJWT []byte     `db:"encryptedKubernetesTokenReviewerJwt"`
	EncryptedCACertificate    []byte     `db:"encryptedKubernetesCaCertificate"`
	RetiredGatewayID          *uuid.UUID `db:"gatewayId"`
	GatewayID                 *uuid.UUID `db:"gatewayV2Id"`
	GatewayPoolID             *uuid.UUID `db:"gatewayPoolId"`
	VerifyTLSCertificate      bool       `db:"verifyTlsCertificate"`
	TemplateID                *uuid.UUID `db:"templateId"`
	ReviewerJWTFromTemplate   bool       `db:"isTokenReviewerJwtTemplateSourced"`
}

func NewKubernetes(conn pgtx.Conn) KubernetesStore {
	own := []string{
		"kubernetesHost", "tokenReviewMode", "allowedNamespaces", "allowedNames", "allowedAudience",
		"encryptedKubernetesTokenReviewerJwt", "encryptedKubernetesCaCertificate", "gatewayId", "gatewayV2Id",
		"gatewayPoolId", "verifyTlsCertificate", "templateId", "isTokenReviewerJwtTemplateSourced",
	}
	return &methodStore[kubernetesRow, models.KubernetesAuth]{
		own: own,
		t: table[kubernetesRow, models.KubernetesAuth]{
			conn: conn, name: "identity_kubernetes_auths", label: "IdentityKubernetesAuth", columns: selectColumns(baseColumns, own),
			model: func(r *kubernetesRow) (*models.KubernetesAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreKubernetesAuth(&models.KubernetesAuthRecord{AuthMethodConfigRecord: base, KubernetesSettings: models.KubernetesSettings{
					KubernetesHost: r.KubernetesHost, TokenReviewMode: r.TokenReviewMode,
					AllowedNamespaces: r.AllowedNamespaces, AllowedNames: r.AllowedNames, AllowedAudience: r.AllowedAudience,
					EncryptedTokenReviewerJWT: r.EncryptedTokenReviewerJWT, EncryptedCACertificate: r.EncryptedCACertificate,
					RetiredGatewayID: r.RetiredGatewayID, GatewayID: r.GatewayID, GatewayPoolID: r.GatewayPoolID,
					VerifyTLSCertificate: r.VerifyTLSCertificate, TemplateID: r.TemplateID,
					ReviewerJWTFromTemplate: r.ReviewerJWTFromTemplate,
				}}), nil
			},
		},
		args: func(a *models.KubernetesAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			return rec.AuthMethodConfigRecord, map[string]any{
				"kubernetesHost": rec.KubernetesHost, "tokenReviewMode": rec.TokenReviewMode,
				"allowedNamespaces": rec.AllowedNamespaces, "allowedNames": rec.AllowedNames, "allowedAudience": rec.AllowedAudience,
				"encryptedKubernetesTokenReviewerJwt": rec.EncryptedTokenReviewerJWT,
				"encryptedKubernetesCaCertificate":    rec.EncryptedCACertificate,
				"gatewayId":                           rec.RetiredGatewayID, "gatewayV2Id": rec.GatewayID, "gatewayPoolId": rec.GatewayPoolID,
				"verifyTlsCertificate": rec.VerifyTLSCertificate, "templateId": rec.TemplateID,
				"isTokenReviewerJwtTemplateSourced": rec.ReviewerJWTFromTemplate,
			}
		},
	}
}
