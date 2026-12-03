package pam

import (
	"bytes"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

// JSONBody encodes v as a request body.
func JSONBody(tt *testing.T, v any) *bytes.Reader {
	tt.Helper()
	raw, err := json.Marshal(v)
	require.NoError(tt, err)
	return bytes.NewReader(raw)
}

// RequireStatus requires the response's status, and shows its body when it differs.
func RequireStatus(tt *testing.T, want int, res api.Responder) {
	tt.Helper()
	require.Equalf(tt, want, res.Base().StatusCode(), "body: %s", apierr.Body(res.Base().Body))
}

// RequireRefused requires the status and the exact error message.
func RequireRefused(tt *testing.T, want int, message string, res api.Responder) {
	tt.Helper()
	RequireStatus(tt, want, res)
	require.Equal(tt, message, apierr.Message(res.Base().Body))
}

// RequirePEMCertificate requires text to hold a parseable PEM certificate.
func RequirePEMCertificate(tt *testing.T, text *string) {
	tt.Helper()
	require.NotNil(tt, text)
	block, _ := pem.Decode([]byte(*text))
	require.NotNilf(tt, block, "not PEM: %q", *text)
	_, err := x509.ParseCertificate(block.Bytes)
	require.NoError(tt, err)
}
