package crypto_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/kms"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestKmsKey_CryptoAuditLog(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record signing and MAC operations without the signature or the MAC", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProject(t, tn)
		signing := kms.NewKey(t, proj, kms.WithUsage(kms.SignVerify), kms.WithAlgorithm("ECC_NIST_P256"))
		macKey := kms.NewKey(t, proj, kms.WithUsage(kms.MAC), kms.WithAlgorithm("HMAC_SHA_256"))
		data := []byte("release-v1.2.3.tar.gz")

		// Action
		signature := signOK(t, tn.Admin.API, signing.ID, "ECDSA_SHA_256", data)
		require.True(t, verify(t, tn.Admin.API, signing.ID, "ECDSA_SHA_256", data, signature, false))
		_, mac := generateMac(t, tn.Admin.API, macKey.ID, data)
		require.True(t, verifyMac(t, tn.Admin.API, macKey.ID, data, mac))

		// Assert
		expected := map[string]map[string]any{
			"cmek-sign":         {"keyId": signing.ID.String(), "signingAlgorithm": "ECDSA_SHA_256"},
			"cmek-verify":       {"keyId": signing.ID.String(), "signingAlgorithm": "ECDSA_SHA_256", "signatureValid": true},
			"cmek-generate-mac": {"keyId": macKey.ID.String(), "macAlgorithm": "HMAC_SHA_256"},
			"cmek-verify-mac":   {"keyId": macKey.ID.String(), "macAlgorithm": "HMAC_SHA_256", "macValid": true},
		}
		for eventType, metadata := range expected {
			events := fixture.WaitForAuditEvents(t, tn, eventType, 1, func(e fixture.AuditEvent) bool {
				return e.Metadata["keyId"] == metadata["keyId"]
			})
			require.Lenf(t, events, 1, "%s", eventType)
			require.Equalf(t, metadata, events[0].Metadata, "%s", eventType)
		}
	})
}
