package service_test

import (
	"bytes"
	"context"
	"net/http"
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	identityauthtest "github.com/infisical/api/internal/domain/platform/identityauth/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func mintCA(t *testing.T) *identityauthtest.TestCert {
	return identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1})
}

func tlsCertAttachInput(w *world, ca *identityauthtest.TestCert) *service.TLSCertAttachInput {
	return &service.TLSCertAttachInput{
		IdentityID: w.identity.ID().String(), CACertificate: ca.PEM,
		Policy: service.PolicyInput{TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), TrustedIPs: []string{"0.0.0.0/0"}},
	}
}

func (w *world) storedTLSCert(t *testing.T) *models.TLSCertAuth {
	t.Helper()
	stored, err := w.tlsCert.FindByIdentityID(t.Context(), w.identity.ID().String(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return stored
}

func TestTLSCertConfig(t *testing.T) {
	t.Run("attach stores the CA encrypted; get returns it; revoke deletes the config", func(t *testing.T) {
		w := newWorld(t)
		ca, id := mintCA(t), w.identity.ID().String()
		if _, err := w.svc.AttachTLSCert(t.Context(), w.actor, tlsCertAttachInput(w, ca)); err != nil {
			t.Fatalf("AttachTLSCert: %v", err)
		}
		if stored := w.storedTLSCert(t); stored == nil || string(stored.EncryptedCACertificate()) == ca.PEM {
			t.Fatalf("stored = %+v", stored)
		}
		_, err := w.svc.AttachTLSCert(t.Context(), w.actor, tlsCertAttachInput(w, ca))
		assertError(t, err, http.StatusBadRequest, "Failed to add TLS Certificate Auth to already configured identity")

		got, err := w.svc.GetTLSCert(t.Context(), w.actor, id)
		if err != nil || got.CACertificate != ca.PEM {
			t.Fatalf("GetTLSCert = %+v, %v", got, err)
		}
		if _, err := w.svc.RevokeTLSCert(t.Context(), w.actor, id); err != nil {
			t.Fatalf("RevokeTLSCert: %v", err)
		}
		if w.storedTLSCert(t) != nil || len(w.revocations) != 1 || w.versionBumps != 1 || len(w.events) != 2 {
			t.Fatalf("after revoke: revocations=%v bumps=%d events=%d", w.revocations, w.versionBumps, len(w.events))
		}
	})

	t.Run("a CA that may not issue for client authentication is refused and nothing is stored", func(t *testing.T) {
		w := newWorld(t)
		in := tlsCertAttachInput(w, mintCA(t))
		in.CACertificate = "not a certificate"
		_, err := w.svc.AttachTLSCert(t.Context(), w.actor, in)
		assertError(t, err, http.StatusBadRequest, "CA certificate could not be read. Provide a PEM-encoded X.509 certificate.")
		if w.storedTLSCert(t) != nil || len(w.events) != 0 {
			t.Fatal("state changed by a refused attach")
		}
	})

	t.Run("an identity without TLS Certificate Auth", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.UpdateTLSCert(t.Context(), w.actor, &service.TLSCertUpdateInput{IdentityID: id})
		assertError(t, err, http.StatusNotFound, "The identity does not have TLS Certificate Auth attached")
		_, err = w.svc.GetTLSCert(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have TLS Certificate Auth attached")
		_, err = w.svc.RevokeTLSCert(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have TLS Certificate auth")
		_, err = w.svc.LoginTLSCert(t.Context(), service.TLSCertLoginInput{IdentityID: id})
		assertError(t, err, http.StatusNotFound, "TLS Certificate auth method not found for identity, did you configure TLS Certificate auth?")
		if len(w.events) != 0 || len(w.revocations) != 0 {
			t.Fatal("state changed by refused requests")
		}
	})
}

func TestUpdateTLSCert(t *testing.T) {
	attached := func(t *testing.T) (*world, *identityauthtest.TestCert) {
		w, ca := newWorld(t), mintCA(t)
		in := tlsCertAttachInput(w, ca)
		in.AllowedCommonNames, in.AllowedSubjectAltNames = ptr("web"), []string{"DNS:web.example.com"}
		if _, err := w.svc.AttachTLSCert(t.Context(), w.actor, in); err != nil {
			t.Fatalf("AttachTLSCert: %v", err)
		}
		return w, ca
	}

	t.Run("turning binding on revokes the method's tokens; saving it again does not", func(t *testing.T) {
		w, _ := attached(t)
		in := service.TLSCertUpdateInput{IdentityID: w.identity.ID().String(), BindTokenToCertificate: ptr(true)}
		if _, err := w.svc.UpdateTLSCert(t.Context(), w.actor, &in); err != nil {
			t.Fatalf("UpdateTLSCert: %v", err)
		}
		if len(w.revocations) != 1 || w.revocations[0] != auth.IdentityAuthMethodTLSCert || w.versionBumps != 1 {
			t.Fatalf("revocations=%v bumps=%d", w.revocations, w.versionBumps)
		}
		if _, err := w.svc.UpdateTLSCert(t.Context(), w.actor, &in); err != nil {
			t.Fatalf("UpdateTLSCert again: %v", err)
		}
		if len(w.revocations) != 1 || w.versionBumps != 1 {
			t.Fatalf("saved again: revocations=%v bumps=%d", w.revocations, w.versionBumps)
		}
	})

	t.Run("an allow list is cleared when asked and kept when left out", func(t *testing.T) {
		w, _ := attached(t)
		updated, err := w.svc.UpdateTLSCert(t.Context(), w.actor, &service.TLSCertUpdateInput{IdentityID: w.identity.ID().String(), ClearAllowedCommonNames: true})
		if err != nil {
			t.Fatalf("UpdateTLSCert: %v", err)
		}
		if rec := updated.Auth.Record(); rec.AllowedCommonNames != nil || len(rec.AllowedSubjectAltNames) != 1 {
			t.Fatalf("settings = %+v", rec.TLSCertSettings)
		}
	})

	t.Run("a different CA is checked before it is stored, and the stored one re-wrapped is not", func(t *testing.T) {
		w, ca := attached(t)
		id := w.identity.ID().String()
		before := w.storedTLSCert(t).Record()
		_, err := w.svc.UpdateTLSCert(t.Context(), w.actor, &service.TLSCertUpdateInput{IdentityID: id, CACertificate: "another"})
		assertError(t, err, http.StatusBadRequest, "CA certificate could not be read. Provide a PEM-encoded X.509 certificate.")
		if got := w.storedTLSCert(t).Record(); got.Version != before.Version || !bytes.Equal(got.EncryptedCACertificate, before.EncryptedCACertificate) {
			t.Fatal("config changed by a refused update")
		}
		if _, err := w.svc.UpdateTLSCert(t.Context(), w.actor, &service.TLSCertUpdateInput{IdentityID: id, CACertificate: "\n" + ca.PEM + "\n"}); err != nil {
			t.Fatalf("re-wrapped CA: %v", err)
		}
	})
}

func TestLoginTLSCert(t *testing.T) {
	w, ca := newWorld(t), mintCA(t)
	in := tlsCertAttachInput(w, ca)
	in.AllowedCommonNames, in.BindTokenToCertificate = ptr("web"), true
	if _, err := w.svc.AttachTLSCert(t.Context(), w.actor, in); err != nil {
		t.Fatalf("AttachTLSCert: %v", err)
	}
	id := w.identity.ID().String()
	web := identityauthtest.MintCert(t, ca, &identityauthtest.CertSpec{CommonName: "web"})
	worker := identityauthtest.MintCert(t, ca, &identityauthtest.CertSpec{CommonName: "worker"})

	got, err := w.svc.LoginTLSCert(context.Background(), service.TLSCertLoginInput{IdentityID: id, ClientCertificate: identityauthtest.CertHeader(web)})
	if err != nil || got.AccessToken != "token" {
		t.Fatalf("LoginTLSCert = %+v, %v", got, err)
	}
	if len(w.verified.Confirmation["x5t#S256"]) != 43 {
		t.Fatalf("the token was not bound to the certificate: %v", w.verified.Confirmation)
	}
	_, err = w.svc.LoginTLSCert(context.Background(), service.TLSCertLoginInput{IdentityID: id, ClientCertificate: identityauthtest.CertHeader(worker)})
	assertError(t, err, http.StatusUnauthorized, "Access denied: TLS Certificate Auth common name not allowed.")
	_, err = w.svc.LoginTLSCert(context.Background(), service.TLSCertLoginInput{IdentityID: id, ClientCertificate: "no certificate"})
	assertError(t, err, http.StatusBadRequest, "Missing client certificate")
}
