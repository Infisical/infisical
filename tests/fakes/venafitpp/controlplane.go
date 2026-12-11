package venafitpp

import (
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one scope's TPP server inside fakenet.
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

// OAuthPath is the path a client requests its access token on, for failing it with Fail.
func (c *ControlPlane) OAuthPath() string { return "/" + c.scope + "/vedauth/authorize/oauth" }

// RequestPath is the path a client submits a certificate request on, for failing it with Fail.
func (c *ControlPlane) RequestPath() string { return "/" + c.scope + "/vedsdk/certificates/request" }

// SeedRetrieve sets how retrieve answers for every certificate of the scope.
func SeedRetrieve(mode RetrieveMode) any { return map[string]any{"retrieve": mode} }

// SeedOmitCertificateDN makes a certificate request answer without the certificate's DN.
func SeedOmitCertificateDN() any { return map[string]any{"omitCertificateDN": true} }
