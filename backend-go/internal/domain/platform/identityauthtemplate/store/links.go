package store

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Link names the configs of a template a write reaches: those of IdentityIDs, or every one when
// IdentityIDs is nil.
type Link struct {
	TemplateID  string
	IdentityIDs []string
}

// LDAPPatch sets only the fields a template edit named.
type LDAPPatch struct {
	URL                        *string
	SearchBase                 *string
	EncryptedBindDN            []byte
	EncryptedBindPass          []byte
	EncryptedLDAPCACertificate []byte
}

func (p LDAPPatch) IsEmpty() bool {
	return p.URL == nil && p.SearchBase == nil && p.EncryptedBindDN == nil && p.EncryptedBindPass == nil && p.EncryptedLDAPCACertificate == nil
}

// KubernetesPatch is the whole connection a Kubernetes template edit copies.
type KubernetesPatch struct {
	KubernetesHost                      *string
	TokenReviewMode                     string
	AllowedAudience                     string
	VerifyTLSCertificate                bool
	EncryptedKubernetesCACertificate    []byte
	EncryptedKubernetesTokenReviewerJWT []byte
	IsTokenReviewerJWTTemplateSourced   bool
	Gateway                             models.GatewayColumns
}

// OIDCPatch is the whole connection an OIDC template edit copies.
type OIDCPatch struct {
	DiscoveryURL           string
	BoundIssuer            string
	BoundAudiences         string
	EncryptedCACertificate []byte
}

// LinkStore writes the template link columns on the LDAP, OIDC and Kubernetes auth configs. Each
// write answers the identities whose config it changed.
type LinkStore interface {
	ApplyLDAP(ctx context.Context, link Link, patch LDAPPatch) ([]string, error)
	ApplyKubernetes(ctx context.Context, link Link, patch KubernetesPatch) ([]string, error)
	ApplyOIDC(ctx context.Context, link Link, patch OIDCPatch) ([]string, error)
	Unlink(ctx context.Context, authMethod string, link Link) ([]string, error)
}

type PostgresLinks struct{ conn pgtx.Conn }

func NewPostgresLinks(conn pgtx.Conn) *PostgresLinks { return &PostgresLinks{conn: conn} }

func (s *PostgresLinks) ApplyLDAP(ctx context.Context, link Link, p LDAPPatch) ([]string, error) {
	columns := map[string]any{}
	if p.URL != nil {
		columns["url"] = *p.URL
	}
	if p.SearchBase != nil {
		columns["searchBase"] = *p.SearchBase
	}
	if p.EncryptedBindDN != nil {
		columns["encryptedBindDN"] = p.EncryptedBindDN
	}
	if p.EncryptedBindPass != nil {
		columns["encryptedBindPass"] = p.EncryptedBindPass
	}
	if p.EncryptedLDAPCACertificate != nil {
		columns["encryptedLdapCaCertificate"] = p.EncryptedLDAPCACertificate
	}
	return s.update(ctx, "identity_ldap_auths", link, columns)
}

func (s *PostgresLinks) ApplyKubernetes(ctx context.Context, link Link, p KubernetesPatch) ([]string, error) {
	return s.update(ctx, "identity_kubernetes_auths", link, map[string]any{
		"kubernetesHost": p.KubernetesHost, "tokenReviewMode": p.TokenReviewMode, "allowedAudience": p.AllowedAudience,
		"verifyTlsCertificate": p.VerifyTLSCertificate, "encryptedKubernetesCaCertificate": p.EncryptedKubernetesCACertificate,
		"encryptedKubernetesTokenReviewerJwt": p.EncryptedKubernetesTokenReviewerJWT,
		"isTokenReviewerJwtTemplateSourced":   p.IsTokenReviewerJWTTemplateSourced,
		"gatewayId":                           p.Gateway.GatewayID, "gatewayV2Id": p.Gateway.GatewayV2ID, "gatewayPoolId": p.Gateway.GatewayPoolID,
	})
}

func (s *PostgresLinks) ApplyOIDC(ctx context.Context, link Link, p OIDCPatch) ([]string, error) {
	return s.update(ctx, "identity_oidc_auths", link, map[string]any{
		"oidcDiscoveryUrl": p.DiscoveryURL, "boundIssuer": p.BoundIssuer, "boundAudiences": p.BoundAudiences,
		"encryptedCaCertificate": p.EncryptedCACertificate,
	})
}

func (s *PostgresLinks) Unlink(ctx context.Context, authMethod string, link Link) ([]string, error) {
	table, ok := configTableByMethod[authMethod]
	if !ok {
		return nil, errutil.BadRequest("Templates with auth method '%s' are not supported", authMethod)
	}
	return s.update(ctx, table, link, map[string]any{"templateId": nil})
}

// update takes the column names from this file only, never from input.
func (s *PostgresLinks) update(ctx context.Context, table string, link Link, columns map[string]any) ([]string, error) {
	args := pgx.NamedArgs{"templateId": link.TemplateID}
	sets := make([]string, 0, len(columns))
	i := 0
	for column, value := range columns {
		name := fmt.Sprintf("c%d", i)
		sets = append(sets, fmt.Sprintf(`"%s" = @%s`, column, name))
		args[name] = value
		i++
	}
	where := `"templateId" = @templateId`
	if link.IdentityIDs != nil {
		where += ` AND "identityId" = ANY(@identityIds::uuid[])`
		args["identityIds"] = link.IdentityIDs
	}
	rows, err := s.conn.Writer().Query(ctx, fmt.Sprintf(`UPDATE %s SET %s WHERE %s RETURNING "identityId"::text`, table, strings.Join(sets, ", "), where), args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to update identity auth template links").WithErrf("identityauthtemplate.update(table=%s): %w", table, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to update identity auth template links").WithErrf("identityauthtemplate.update(table=%s): %w", table, err)
	}
	return ids, nil
}
