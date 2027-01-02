package service

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
)

func (h *harness) addRSACert(t *testing.T) *models.Certificate {
	t.Helper()
	cert := h.addCert(t, nil)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(9), Subject: pkix.Name{CommonName: "example.com"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, _ := x509.MarshalPKCS8PrivateKey(key)
	if err := h.store.CreateBody(t.Context(), cert.ID(), models.Body{EncryptedCertificate: der}); err != nil {
		t.Fatal(err)
	}
	if err := h.store.CreateSecret(t.Context(), cert.ID(), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})); err != nil {
		t.Fatal(err)
	}
	return cert
}

func TestExportPKCS12_RSA(t *testing.T) {
	h := newHarness(t)
	cert := h.addRSACert(t)
	id := cert.ID()
	keystore, err := h.svc.ExportPKCS12(t.Context(), h.actor, Lookup{ID: &id}, "Secr3t-pass!", "alias")
	if err != nil {
		t.Fatal(err)
	}
	if keystore.Certificate.ID() != id || len(keystore.Data) == 0 {
		t.Fatalf("keystore = %+v", keystore)
	}
}

func TestExportPKCS12_Rejections(t *testing.T) {
	cases := map[string]struct {
		setup   func(h *harness) Lookup
		status  int
		message string
	}{
		"not found": {func(*harness) Lookup { id := uuid.New(); return Lookup{ID: &id} }, 404, "not found"},
		"private key denied": {func(h *harness) Lookup {
			h.permission.denied[ActionReadPrivateKey] = true
			id := h.addRSACert(t).ID()
			return Lookup{ID: &id}
		}, 403, "read-private-key"},
		"read denied": {func(h *harness) Lookup {
			h.permission.denied[ActionRead] = true
			id := h.addRSACert(t).ID()
			return Lookup{ID: &id}
		}, 403, "read"},
		"application without a grant": {func(h *harness) Lookup {
			id := h.addCert(t, func(r *models.Record) { app := uuid.New(); r.ApplicationID = &app }).ID()
			return Lookup{ID: &id}
		}, 403, "private key"},
		"deleted": {func(h *harness) Lookup {
			id := h.addRSACert(t).ID()
			h.store.MarkDeleted(id, time.Now())
			return Lookup{ID: &id}
		}, 400, "no longer available"},
		"non-RSA key": {func(h *harness) Lookup {
			id := h.addCert(t, nil).ID()
			return Lookup{ID: &id}
		}, 400, "not supported for this key type"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			_, err := h.svc.ExportPKCS12(t.Context(), h.actor, tc.setup(h), "Secr3t-pass!", "alias")
			if statusOf(err) != tc.status || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("err = %v, want %d containing %q", err, tc.status, tc.message)
			}
		})
	}
}
