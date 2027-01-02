package service_test

import (
	"bytes"
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
)

var sealed = []byte("sealed:")

// fakeKeys opens data sealed by seal, so a test fails if the service skips decryption.
type fakeKeys struct{}

func (fakeKeys) DecryptCertificateData(_ context.Context, projectID string, cipherText []byte) ([]byte, error) {
	prefix := append(append([]byte{}, sealed...), projectID...)
	if !bytes.HasPrefix(cipherText, prefix) {
		return nil, errors.New("not sealed for this project")
	}
	return cipherText[len(prefix):], nil
}

func seal(projectID string, data []byte) []byte {
	return append(append(append([]byte{}, sealed...), projectID...), data...)
}

type keyFixture struct {
	privatePEM []byte
	cert       *x509.Certificate
}

func newKeyFixture(t *testing.T, key crypto.Signer) keyFixture {
	t.Helper()
	der, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(0xABCDEF), Subject: pkix.Name{CommonName: "release"}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(24 * time.Hour)}
	raw, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, key.Public(), key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(raw)
	require.NoError(t, err)
	return keyFixture{privatePEM: pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), cert: cert}
}

func (e *env) seedMaterial(rec models.Record, source models.KeySource, f keyFixture) {
	m := models.CertificateMaterial{CertificateID: *rec.CertificateID, KeySource: source, NotAfter: f.cert.NotAfter, EncryptedCertificate: seal(rec.ProjectID, f.cert.Raw)}
	if source == models.KeySourceInfisical {
		m.EncryptedPrivateKey = seal(rec.ProjectID, f.privatePEM)
	}
	e.store.SeedCertificateMaterial(m)
}

func TestPublicKey(t *testing.T) {
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	ecKey, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	require.NoError(t, err)

	cases := []struct {
		name      string
		key       crypto.Signer
		source    models.KeySource
		algorithm string
	}{
		{"rsa key reports its real size", rsaKey, models.KeySourceInfisical, "RSA_2048"},
		{"ec key from infisical", ecKey, models.KeySourceInfisical, "ECC_NIST_P384"},
		{"hsm key is read from the certificate", ecKey, models.KeySourceHSM, "ECC_NIST_P384"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, models.RoleAuditor)
			rec := e.seed(models.StatusActive, true)
			e.seedMaterial(rec, tc.source, newKeyFixture(t, tc.key))

			key, err := e.svc.PublicKey(context.Background(), e.actor, rec.ID)
			require.NoError(t, err)
			require.Equal(t, tc.algorithm, key.Algorithm)
			want, err := x509.MarshalPKIXPublicKey(tc.key.Public())
			require.NoError(t, err)
			require.Equal(t, want, key.DER)
		})
	}
}

func TestPublicKeyRejections(t *testing.T) {
	t.Run("no certificate", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusPending, false)
		_, err := e.svc.PublicKey(context.Background(), e.actor, rec.ID)
		requireErr(t, err, http.StatusBadRequest, "Signer 'release-signer' has no certificate attached yet.")
	})
	t.Run("missing private key", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusActive, true)
		e.store.SeedCertificateMaterial(models.CertificateMaterial{CertificateID: *rec.CertificateID, KeySource: models.KeySourceInfisical})
		_, err := e.svc.PublicKey(context.Background(), e.actor, rec.ID)
		requireErr(t, err, http.StatusNotFound, "Certificate secret for certificate with ID '"+rec.CertificateID.String()+"' not found")
	})
	t.Run("non member", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		e.perm.access = models.Access{ProjectMember: true}
		rec := e.seed(models.StatusActive, true)
		_, err := e.svc.PublicKey(context.Background(), e.actor, rec.ID)
		requireErr(t, err, http.StatusForbidden, "")
	})
}

func TestExportCertificate(t *testing.T) {
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	fixture := newKeyFixture(t, ecKey)

	e := newEnv(t, models.RoleOperator)
	rec := e.seed(models.StatusActive, true)
	e.seedMaterial(rec, models.KeySourceInfisical, fixture)

	exported, err := e.svc.ExportCertificate(context.Background(), e.actor, rec.ID)
	require.NoError(t, err)
	require.Equal(t, "abcdef", exported.SerialNumber)
	block, _ := pem.Decode([]byte(exported.PEM))
	require.NotNil(t, block)
	require.Equal(t, fixture.cert.Raw, block.Bytes)

	t.Run("missing body", func(t *testing.T) {
		e := newEnv(t, models.RoleAdmin)
		rec := e.seed(models.StatusActive, true)
		_, err := e.svc.ExportCertificate(context.Background(), e.actor, rec.ID)
		requireErr(t, err, http.StatusBadRequest, "Certificate body not found for signer 'release-signer'.")
	})
	t.Run("non member cannot export", func(t *testing.T) {
		e := newEnv(t, models.RoleAuditor)
		e.perm.access = models.Access{ProjectMember: true}
		rec := e.seed(models.StatusActive, true)
		e.seedMaterial(rec, models.KeySourceInfisical, fixture)
		_, err := e.svc.ExportCertificate(context.Background(), e.actor, rec.ID)
		requireErr(t, err, http.StatusForbidden, "")
	})
}
