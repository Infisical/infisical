package providers

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/ssh"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
)

func sshInputs(extra Inputs) Inputs {
	in := Inputs{"principals": []any{"ubuntu", "deploy"}}
	for k, v := range extra {
		in[k] = v
	}
	return in
}

func TestSSHGeneratesCAOnFirstCreate(t *testing.T) {
	out, err := SSH{}.ValidateInputs(t.Context(), sshInputs(Inputs{"caKeyAlgorithm": "EC_prime256v1"}), ValidateMeta{})
	require.NoError(t, err)
	require.Contains(t, out["caPublicKey"], "ecdsa-sha2-nistp256 ")
	require.Equal(t, "ED25519", out["keyAlgorithm"])
	require.NoError(t, SSH{}.ValidateConnection(t.Context(), out, ""))
}

func TestSSHReusesStoredCAWhenAlgorithmUnchanged(t *testing.T) {
	stored, err := SSH{}.ValidateInputs(t.Context(), sshInputs(nil), ValidateMeta{})
	require.NoError(t, err)
	edited := sshInputs(Inputs{"caPrivateKey": stored["caPrivateKey"], "caPublicKey": stored["caPublicKey"]})
	out, err := SSH{}.ValidateInputs(t.Context(), edited, ValidateMeta{PreviousInputs: stored})
	require.NoError(t, err)
	require.Equal(t, stored["caPublicKey"], out["caPublicKey"])
}

func TestSSHLegacyStoredWithoutCAAlgorithmIsED25519(t *testing.T) {
	stored, err := SSH{}.ValidateInputs(t.Context(), sshInputs(nil), ValidateMeta{})
	require.NoError(t, err)
	delete(stored, "caKeyAlgorithm")
	edited := sshInputs(Inputs{"caPrivateKey": stored["caPrivateKey"], "caPublicKey": stored["caPublicKey"]})
	out, err := SSH{}.ValidateInputs(t.Context(), edited, ValidateMeta{PreviousInputs: stored})
	require.NoError(t, err)
	require.Equal(t, stored["caPublicKey"], out["caPublicKey"])
}

func TestSSHRegeneratesCAWhenAlgorithmChanges(t *testing.T) {
	stored, err := SSH{}.ValidateInputs(t.Context(), sshInputs(nil), ValidateMeta{})
	require.NoError(t, err)
	edited := sshInputs(Inputs{"caPrivateKey": stored["caPrivateKey"], "caPublicKey": stored["caPublicKey"], "caKeyAlgorithm": "EC_secp384r1"})
	out, err := SSH{}.ValidateInputs(t.Context(), edited, ValidateMeta{PreviousInputs: stored})
	require.NoError(t, err)
	require.Contains(t, out["caPublicKey"], "ecdsa-sha2-nistp384 ")
}

func TestSSHRejectsUnsupportedStoredCAType(t *testing.T) {
	_, err := SSH{}.ValidateInputs(t.Context(), sshInputs(Inputs{"caPrivateKey": "x", "caPublicKey": "ssh-dss AAAA x"}), ValidateMeta{})
	require.ErrorContains(t, err, "Unsupported SSH key type 'ssh-dss'")
}

func TestSSHTTLLimits(t *testing.T) {
	_, err := SSH{}.ValidateInputs(t.Context(), sshInputs(nil), ValidateMeta{DefaultTTL: "8d"})
	require.ErrorContains(t, err, "SSH default TTL must be 7 days or less")
	_, err = SSH{}.ValidateInputs(t.Context(), sshInputs(nil), ValidateMeta{MaxTTL: "8d"})
	require.ErrorContains(t, err, "SSH max TTL must be 7 days or less")
	_, err = SSH{}.ValidateInputs(t.Context(), sshInputs(nil), ValidateMeta{DefaultTTL: "7d", MaxTTL: "7d"})
	require.NoError(t, err)
}

func TestSSHCreateSignsCertificate(t *testing.T) {
	now := time.Now()
	p := SSH{Now: func() time.Time { return now }}
	stored, err := p.ValidateInputs(t.Context(), sshInputs(Inputs{"caKeyAlgorithm": "RSA_2048"}), ValidateMeta{})
	require.NoError(t, err)

	_, err = p.Create(t.Context(), CreateRequest{Inputs: stored, ExpireAt: now.Add(8 * 24 * time.Hour), Config: &models.LeaseConfig{Principals: []string{"ubuntu"}}})
	require.ErrorContains(t, err, "SSH lease TTL must be 7 days or less")
	_, err = p.Create(t.Context(), CreateRequest{Inputs: stored, ExpireAt: now.Add(time.Hour)})
	require.ErrorContains(t, err, "SSH lease requires at least one principal in config.principals")
	_, err = p.Create(t.Context(), CreateRequest{Inputs: stored, ExpireAt: now.Add(time.Hour), Config: &models.LeaseConfig{Principals: []string{"root"}}})
	require.ErrorContains(t, err, "Requested principals not in allowed list: root")

	issued, err := p.Create(t.Context(), CreateRequest{
		Inputs: stored, ExpireAt: now.Add(time.Hour), Identity: Identity{Name: "Jane Doe"},
		Config: &models.LeaseConfig{Principals: []string{"ubuntu"}},
	})
	require.NoError(t, err)
	parsed, _, _, _, err := ssh.ParseAuthorizedKey([]byte(issued.Data["SIGNED_KEY"].(string)))
	require.NoError(t, err)
	cert := parsed.(*ssh.Certificate)
	require.Equal(t, []string{"ubuntu"}, cert.ValidPrincipals)
	require.Equal(t, "infisical-jane-doe", cert.KeyId)
	require.Equal(t, uint64(now.Add(time.Hour).Unix()), cert.ValidBefore)
	caKey, _, _, _, err := ssh.ParseAuthorizedKey([]byte(stored["caPublicKey"].(string)))
	require.NoError(t, err)
	checker := ssh.CertChecker{IsUserAuthority: func(k ssh.PublicKey) bool { return string(k.Marshal()) == string(caKey.Marshal()) }}
	require.NoError(t, checker.CheckCert("ubuntu", cert))
}
