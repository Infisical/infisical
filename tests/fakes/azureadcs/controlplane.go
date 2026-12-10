package azureadcs

import (
	"crypto/x509"
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one scope's AD CS server inside fakenet.
type ControlPlane struct {
	*fakenet.Scope[Server]
	scope string
}

// Open returns the server for a scope, which has to be tracked with fakenet.Track
// before its URL reaches Infisical.
func Open(tt *testing.T, adminURL, scope string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{fakenet.Open[Server](tt, adminURL, Service.Host(), scope), scope}
}

// SubmitPath is the path a client posts a certificate request on, for failing it with Fail.
func (c *ControlPlane) SubmitPath() string { return "/" + c.scope + "/certsrv/certfnsh.asp" }

// WithTemplates is a seed publishing certificate templates on the CA.
func WithTemplates(names ...string) map[string]any {
	return map[string]any{"templates": names}
}

// WithCATemplates is a seed publishing templates that issue CA certificates, such as
// SubCA.
func WithCATemplates(names ...string) map[string]any {
	return map[string]any{"caTemplates": names}
}

// WithTemplateUsages is a seed publishing a template whose certificates carry the
// application policies (extended key usages) given, as an AD CS administrator sets them
// on the template's Extensions tab.
func WithTemplateUsages(template string, usages ...x509.ExtKeyUsage) map[string]any {
	return map[string]any{"templateUsages": map[string][]x509.ExtKeyUsage{template: usages}}
}
