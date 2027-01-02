// Package models holds machine identity auth templates: a named set of auth method settings an
// org's identities link to. An edit to a template is copied into every linked config.
package models

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Method is an auth method a template can hold settings for.
type Method string

const (
	MethodLDAP       Method = "ldap"
	MethodKubernetes Method = "kubernetes"
	MethodOIDC       Method = "oidc"
)

// fieldKeys are the API's template field names per method, which a patch may set.
var fieldKeys = map[Method][]string{
	MethodLDAP:       {"url", "bindDN", "bindPass", "searchBase", "ldapCaCertificate"},
	MethodKubernetes: {"tokenReviewMode", "kubernetesHost", "caCert", "verifyTlsCertificate", "tokenReviewerJwt", "gatewayId", "gatewayPoolId", "allowedAudience"},
	MethodOIDC:       {"oidcDiscoveryUrl", "boundIssuer", "boundAudiences", "caCert"},
}

// secretFieldKeys never leave the backend; reads answer a has<Field> presence flag instead.
var secretFieldKeys = map[Method][]string{
	MethodLDAP:       {"bindPass"},
	MethodKubernetes: {"tokenReviewerJwt"},
}

// gatewayFieldKeys live in columns rather than the encrypted fields so they can carry a foreign key.
var gatewayFieldKeys = []string{"gatewayId", "gatewayPoolId"}

// IsSupportedMethod reports whether templates exist for the method.
func IsSupportedMethod(method string) bool {
	_, ok := fieldKeys[Method(method)]
	return ok
}

// GatewayColumns are where a Kubernetes template keeps its gateway. GatewayID is the retired v1 column.
type GatewayColumns struct {
	GatewayID     *string
	GatewayV2ID   *string
	GatewayPoolID *string
}

// Record is a template as stored.
type Record struct {
	ID              string
	OrgID           string
	Name            string
	AuthMethod      string
	EncryptedFields []byte
	Gateway         GatewayColumns
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

type Template struct{ r Record }

// NewTemplate creates a template for the org holding the encrypted settings.
func NewTemplate(orgID, name, authMethod string, encryptedFields []byte, gatewayV2ID, gatewayPoolID *string, now time.Time) *Template {
	return &Template{r: Record{
		ID: uuid.NewString(), OrgID: orgID, Name: name, AuthMethod: authMethod, EncryptedFields: encryptedFields,
		Gateway: GatewayColumns{GatewayV2ID: gatewayV2ID, GatewayPoolID: gatewayPoolID}, CreatedAt: now, UpdatedAt: now,
	}}
}

func RestoreTemplate(r *Record) *Template { return &Template{r: *r} }

func (t *Template) ID() string                     { return t.r.ID }
func (t *Template) OrgID() string                  { return t.r.OrgID }
func (t *Template) Name() string                   { return t.r.Name }
func (t *Template) AuthMethod() string             { return t.r.AuthMethod }
func (t *Template) EncryptedFields() []byte        { return t.r.EncryptedFields }
func (t *Template) GatewayColumns() GatewayColumns { return t.r.Gateway }
func (t *Template) CreatedAt() time.Time           { return t.r.CreatedAt }
func (t *Template) UpdatedAt() time.Time           { return t.r.UpdatedAt }
func (t *Template) Record() Record                 { return t.r }

// StoredFields is what the encrypted fields hold: the settings without the gateway.
func StoredFields(fields map[string]any) map[string]any {
	stored := make(map[string]any, len(fields))
	for k, v := range fields {
		if !slices.Contains(gatewayFieldKeys, k) {
			stored[k] = v
		}
	}
	return stored
}

// WithGatewayFields adds the gateway columns back to a Kubernetes template's fields, as a plain
// gatewayId: the gatewayV2Id column name stays out of the API.
func (t *Template) WithGatewayFields(stored map[string]any) map[string]any {
	if !slices.Contains(fieldKeys[Method(t.r.AuthMethod)], "gatewayId") {
		return stored
	}
	out := make(map[string]any, len(stored)+2)
	for k, v := range stored {
		out[k] = v
	}
	out["gatewayId"] = stringOrNil(t.r.Gateway.GatewayV2ID)
	out["gatewayPoolId"] = stringOrNil(t.r.Gateway.GatewayPoolID)
	return out
}

// AssertPatchKeys refuses fields that do not belong to the template's method.
func (t *Template) AssertPatchKeys(patchKeys []string) error {
	allowed := fieldKeys[Method(t.r.AuthMethod)]
	var invalid []string
	for _, key := range patchKeys {
		if !slices.Contains(allowed, key) {
			invalid = append(invalid, key)
		}
	}
	if len(invalid) > 0 {
		return errutil.BadRequest("%s", fmt.Sprintf("Template fields [%s] are not valid for a '%s' auth template", strings.Join(invalid, ", "), t.r.AuthMethod))
	}
	return nil
}

// AssertNoLinksSince refuses an edit authorized against checked when a config linked since.
func (t *Template) AssertNoLinksSince(checked, linked []string) error {
	unchecked := 0
	for _, id := range linked {
		if !slices.Contains(checked, id) {
			unchecked++
		}
	}
	if unchecked == 0 {
		return nil
	}
	noun := "identities were"
	if unchecked == 1 {
		noun = "identity was"
	}
	return errutil.Conflict("%s", fmt.Sprintf("%d %s linked to auth template '%s' while it was being edited. Retry the update.", unchecked, noun, t.r.Name))
}

// RedactedFields replaces each write-only credential with its presence flag.
func (t *Template) RedactedFields(fields map[string]any) map[string]any {
	out := make(map[string]any, len(fields))
	for k, v := range fields {
		out[k] = v
	}
	for _, key := range secretFieldKeys[Method(t.r.AuthMethod)] {
		value, isString := out[key].(string)
		delete(out, key)
		out["has"+strings.ToUpper(key[:1])+key[1:]] = isString && value != ""
	}
	return out
}

func stringOrNil(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}
