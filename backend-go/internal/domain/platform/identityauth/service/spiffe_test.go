package service_test

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	identityauthtest "github.com/infisical/api/internal/domain/platform/identityauth/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// spiffeBundles is the bundle endpoint and the key-miss cooldown.
type spiffeBundles struct {
	bundle  string
	err     error
	fetches []string
	// claims is whether a login gets the cooldown's one refresh.
	claims bool
}

func (b *spiffeBundles) FetchBundle(_ context.Context, endpointURL, caCert string) (string, error) {
	b.fetches = append(b.fetches, endpointURL+"|"+caCert)
	return b.bundle, b.err
}

func (b *spiffeBundles) ClaimRefresh(context.Context, uuid.UUID) bool { return b.claims }

const (
	spiffeWorkload = "spiffe://example.org/ns/prod/sa/api"
	spiffeEndpoint = "https://spire.example.org/bundle"
)

func spiffeStaticInput(t *testing.T, w *world, authority *identityauthtest.SPIFFEAuthority) *service.SPIFFEAttachInput {
	return &service.SPIFFEAttachInput{
		IdentityID: w.identity.ID().String(), TrustDomain: "example.org",
		AllowedSPIFFEIDs: "spiffe://example.org/ns/prod/**", AllowedAudiences: "infisical",
		TrustBundle: service.SPIFFETrustBundle{
			Profile: models.SPIFFEProfileStatic, Bundle: identityauthtest.SPIFFEBundleJSON(t, authority.JWK("jwt-svid")),
		},
		Policy: service.PolicyInput{
			TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0", "::/0"},
		},
	}
}

func spiffeRemoteInput(t *testing.T, w *world, authority *identityauthtest.SPIFFEAuthority) *service.SPIFFEAttachInput {
	in := spiffeStaticInput(t, w, authority)
	w.spiffeBundles.bundle = in.TrustBundle.Bundle
	in.TrustBundle = service.SPIFFETrustBundle{
		Profile: models.SPIFFEProfileHTTPSWebBundle, EndpointURL: spiffeEndpoint, CACert: "ca pem", RefreshHintSeconds: 600,
	}
	return in
}

func mustAttachSPIFFE(t *testing.T, w *world, in *service.SPIFFEAttachInput) {
	t.Helper()
	if _, err := w.svc.AttachSPIFFE(t.Context(), w.actor, in); err != nil {
		t.Fatalf("AttachSPIFFE: %v", err)
	}
}

func (w *world) storedSPIFFE(t *testing.T) *models.SPIFFEAuth {
	t.Helper()
	found, err := w.spiffe.FindByIdentityID(t.Context(), w.identity.ID().String(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return found
}

func (w *world) loginSPIFFE(t *testing.T, svid string) error {
	t.Helper()
	got, err := w.svc.LoginSPIFFE(t.Context(), service.SPIFFELoginInput{IdentityID: w.identity.ID().String(), JWT: svid})
	if err == nil && got.AccessToken != "token" {
		t.Fatalf("LoginSPIFFE = %+v", got)
	}
	return err
}

func TestLoginSPIFFE(t *testing.T) {
	soon := time.Now().Add(time.Minute)

	t.Run("logs in with a JWT-SVID signed by a key in the static bundle", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		mustAttachSPIFFE(t, w, spiffeStaticInput(t, w, authority))
		if err := w.loginSPIFFE(t, authority.SVID(t, spiffeWorkload, "infisical", soon)); err != nil {
			t.Fatalf("LoginSPIFFE: %v", err)
		}
		if len(w.spiffeBundles.fetches) != 0 {
			t.Fatalf("a static bundle was fetched: %v", w.spiffeBundles.fetches)
		}
	})

	t.Run("fetches and caches a remote bundle once, then verifies from the cache", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		mustAttachSPIFFE(t, w, spiffeRemoteInput(t, w, authority))
		if w.storedSPIFFE(t).Record().EncryptedCachedBundleJWKS != nil {
			t.Fatal("attaching cached the bundle it validated")
		}
		for range 2 {
			if err := w.loginSPIFFE(t, authority.SVID(t, spiffeWorkload, "infisical", soon)); err != nil {
				t.Fatalf("LoginSPIFFE: %v", err)
			}
		}
		// One fetch to validate the attach, one by the first login.
		if len(w.spiffeBundles.fetches) != 2 || w.spiffeBundles.fetches[1] != spiffeEndpoint+"|ca pem" {
			t.Fatalf("fetches = %v", w.spiffeBundles.fetches)
		}
		rec := w.storedSPIFFE(t).Record()
		if string(rec.EncryptedCachedBundleJWKS) != "enc:"+w.spiffeBundles.bundle || rec.CachedBundleLastRefreshedAt == nil {
			t.Fatalf("cached bundle = %q at %v", rec.EncryptedCachedBundleJWKS, rec.CachedBundleLastRefreshedAt)
		}
	})

	// rotated is a config whose cached bundle predates the key the SVID is signed with.
	rotated := func(t *testing.T) (*world, string) {
		w, old, current := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1"), identityauthtest.NewSPIFFEAuthority(t, "key-2")
		mustAttachSPIFFE(t, w, spiffeRemoteInput(t, w, old))
		if err := w.loginSPIFFE(t, old.SVID(t, spiffeWorkload, "infisical", soon)); err != nil {
			t.Fatalf("LoginSPIFFE: %v", err)
		}
		w.spiffeBundles.bundle = identityauthtest.SPIFFEBundleJSON(t, current.JWK("jwt-svid"))
		return w, current.SVID(t, spiffeWorkload, "infisical", soon)
	}

	t.Run("refetches a cached bundle once when the SVID's key is missing from it", func(t *testing.T) {
		w, svid := rotated(t)
		if err := w.loginSPIFFE(t, svid); err != nil {
			t.Fatalf("LoginSPIFFE: %v", err)
		}
		if len(w.spiffeBundles.fetches) != 3 {
			t.Fatalf("fetches = %v", w.spiffeBundles.fetches)
		}
		if got := string(w.storedSPIFFE(t).Record().EncryptedCachedBundleJWKS); got != "enc:"+w.spiffeBundles.bundle {
			t.Fatalf("the refetched bundle was not cached: %q", got)
		}
	})

	t.Run("refuses a missing key without refetching when another login holds the cooldown", func(t *testing.T) {
		w, svid := rotated(t)
		w.spiffeBundles.claims = false
		cached := w.storedSPIFFE(t).Record().EncryptedCachedBundleJWKS
		assertError(t, w.loginSPIFFE(t, svid), http.StatusUnauthorized, models.SVIDNoMatchingKey)
		if len(w.spiffeBundles.fetches) != 2 || !bytes.Equal(w.storedSPIFFE(t).Record().EncryptedCachedBundleJWKS, cached) {
			t.Fatalf("the bundle was refetched: %v", w.spiffeBundles.fetches)
		}
	})

	t.Run("refuses an SVID for another audience, signed by an unknown key, or for a SPIFFE ID that is not allowed", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		mustAttachSPIFFE(t, w, spiffeStaticInput(t, w, authority))
		unknown := identityauthtest.NewSPIFFEAuthority(t, "key-9")
		assertError(t, w.loginSPIFFE(t, authority.SVID(t, spiffeWorkload, "vault", soon)), http.StatusUnauthorized, models.SVIDAudienceInvalid)
		// A static bundle has nothing to refetch.
		assertError(t, w.loginSPIFFE(t, unknown.SVID(t, spiffeWorkload, "infisical", soon)), http.StatusUnauthorized, models.SVIDNoMatchingKey)
		assertError(t, w.loginSPIFFE(t, authority.SVID(t, "spiffe://example.org/ns/dev/sa/api", "infisical", soon)), http.StatusUnauthorized, "Access denied")
		assertError(t, w.loginSPIFFE(t, authority.SVID(t, "spiffe://other.org/ns/prod/sa/api", "infisical", soon)), http.StatusUnauthorized, "Access denied")
		if w.verified != nil || len(w.spiffeBundles.fetches) != 0 {
			t.Fatalf("verified = %v, fetches = %v", w.verified, w.spiffeBundles.fetches)
		}
	})

	t.Run("answers a remote bundle that cannot be fetched as a bad request, echoing why", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		mustAttachSPIFFE(t, w, spiffeRemoteInput(t, w, authority))
		svid := authority.SVID(t, spiffeWorkload, "infisical", soon)
		w.spiffeBundles.err = errors.New("connect ECONNREFUSED")
		assertError(t, w.loginSPIFFE(t, svid), http.StatusBadRequest, "Failed to fetch SPIFFE trust bundle from remote endpoint: connect ECONNREFUSED")
		w.spiffeBundles.err = service.ErrSPIFFEEndpointRefused
		assertError(t, w.loginSPIFFE(t, svid), http.StatusBadRequest, "Local IPs not allowed as URL")
		if w.storedSPIFFE(t).Record().EncryptedCachedBundleJWKS != nil {
			t.Fatal("a failed fetch was cached")
		}
	})

	t.Run("answers an identity without SPIFFE Auth as not found", func(t *testing.T) {
		w := newWorld(t)
		assertError(t, w.loginSPIFFE(t, "svid"), http.StatusNotFound, "SPIFFE auth method not found for identity, did you configure SPIFFE auth?")
	})
}

func TestAttachSPIFFE(t *testing.T) {
	t.Run("stores a static bundle encrypted and answers it decrypted", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		in := spiffeStaticInput(t, w, authority)
		config, err := w.svc.AttachSPIFFE(t.Context(), w.actor, in)
		if err != nil {
			t.Fatalf("AttachSPIFFE: %v", err)
		}
		rec := w.storedSPIFFE(t).Record()
		if string(rec.EncryptedCABundleJWKS) != "enc:"+in.TrustBundle.Bundle || rec.BundleEndpointURL != nil || rec.BundleRefreshHintSeconds != 300 {
			t.Fatalf("stored = %+v", rec.SPIFFESettings)
		}
		if config.TrustBundle != (service.SPIFFETrustBundle{Profile: "static", Bundle: in.TrustBundle.Bundle}) || config.OrgID != w.identity.OrgID().String() {
			t.Fatalf("config = %+v", config)
		}
		if len(w.events) != 1 {
			t.Fatalf("events = %+v", w.events)
		}
	})

	t.Run("fetches a remote bundle to check it before storing the endpoint", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		config, err := w.svc.AttachSPIFFE(t.Context(), w.actor, spiffeRemoteInput(t, w, authority))
		if err != nil {
			t.Fatalf("AttachSPIFFE: %v", err)
		}
		if len(w.spiffeBundles.fetches) != 1 || w.spiffeBundles.fetches[0] != spiffeEndpoint+"|ca pem" {
			t.Fatalf("fetches = %v", w.spiffeBundles.fetches)
		}
		rec := w.storedSPIFFE(t).Record()
		if rec.EncryptedCABundleJWKS != nil || *rec.BundleEndpointURL != spiffeEndpoint || string(rec.EncryptedBundleEndpointCACert) != "enc:ca pem" || rec.BundleRefreshHintSeconds != 600 {
			t.Fatalf("stored = %+v", rec.SPIFFESettings)
		}
		want := service.SPIFFETrustBundle{Profile: "https_web_bundle", EndpointURL: spiffeEndpoint, CACert: "ca pem", RefreshHintSeconds: 600}
		if config.TrustBundle != want {
			t.Fatalf("trust bundle = %+v", config.TrustBundle)
		}
	})

	t.Run("refuses a static bundle with no JWT-SVID keys and a remote one that cannot be fetched or is refused", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		in := spiffeStaticInput(t, w, authority)
		in.TrustBundle.Bundle = identityauthtest.SPIFFEBundleJSON(t, authority.JWK("x509-svid"))
		_, err := w.svc.AttachSPIFFE(t.Context(), w.actor, in)
		var refused *errutil.Error
		if !errors.As(err, &refused) || refused.Status != http.StatusBadRequest {
			t.Fatalf("error = %v", err)
		}

		remote := spiffeRemoteInput(t, w, authority)
		w.spiffeBundles.err = errors.New("timeout")
		_, err = w.svc.AttachSPIFFE(t.Context(), w.actor, remote)
		assertError(t, err, http.StatusBadRequest, "Failed to fetch or validate the remote SPIFFE trust bundle. Verify the bundle endpoint URL and CA certificate are correct.")
		w.spiffeBundles.err = service.ErrSPIFFEEndpointRefused
		_, err = w.svc.AttachSPIFFE(t.Context(), w.actor, remote)
		assertError(t, err, http.StatusBadRequest, "Local IPs not allowed as URL")
		w.spiffeBundles.err, w.spiffeBundles.bundle = nil, "<html>"
		_, err = w.svc.AttachSPIFFE(t.Context(), w.actor, remote)
		assertError(t, err, http.StatusBadRequest, "The SPIFFE trust bundle is not valid JSON")

		if w.storedSPIFFE(t) != nil || len(w.events) != 0 {
			t.Fatalf("stored = %v, events = %+v", w.storedSPIFFE(t), w.events)
		}
	})

	t.Run("refuses an identity that already has SPIFFE Auth, or one the actor may not manage", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		w.denyManage = errutil.Forbidden("no")
		if _, err := w.svc.AttachSPIFFE(t.Context(), w.actor, spiffeStaticInput(t, w, authority)); err == nil || w.storedSPIFFE(t) != nil {
			t.Fatalf("error = %v, stored = %v", err, w.storedSPIFFE(t))
		}
		w.denyManage = nil
		mustAttachSPIFFE(t, w, spiffeStaticInput(t, w, authority))
		before := w.storedSPIFFE(t).Record()
		again := spiffeStaticInput(t, w, authority)
		again.TrustDomain = "other.org"
		_, err := w.svc.AttachSPIFFE(t.Context(), w.actor, again)
		assertError(t, err, http.StatusBadRequest, "Failed to add SPIFFE Auth to already configured identity")
		if after := w.storedSPIFFE(t).Record(); after.TrustDomain != before.TrustDomain || after.Version != before.Version {
			t.Fatalf("the config changed: %+v", after)
		}
	})
}

func TestUpdateSPIFFE(t *testing.T) {
	t.Run("switches a remote config to a static bundle, clearing the endpoint", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		mustAttachSPIFFE(t, w, spiffeRemoteInput(t, w, authority))
		static := spiffeStaticInput(t, w, authority).TrustBundle
		config, err := w.svc.UpdateSPIFFE(t.Context(), w.actor, &service.SPIFFEUpdateInput{
			IdentityID: w.identity.ID().String(), AllowedAudiences: ptr("infisical, vault"), TrustBundle: &static,
		})
		if err != nil {
			t.Fatalf("UpdateSPIFFE: %v", err)
		}
		rec := w.storedSPIFFE(t).Record()
		if rec.ConfigurationType != "static" || rec.BundleEndpointURL != nil || rec.EncryptedBundleEndpointCACert != nil ||
			string(rec.EncryptedCABundleJWKS) != "enc:"+static.Bundle || rec.BundleRefreshHintSeconds != 600 {
			t.Fatalf("stored = %+v", rec.SPIFFESettings)
		}
		if rec.AllowedAudiences != "infisical, vault" || rec.TrustDomain != "example.org" || rec.Policy.TTL != 3600 {
			t.Fatalf("stored = %+v", rec)
		}
		if config.TrustBundle != static || len(w.events) != 2 {
			t.Fatalf("config = %+v, events = %d", config.TrustBundle, len(w.events))
		}
	})

	t.Run("keeps the trust bundle when the update names none", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		mustAttachSPIFFE(t, w, spiffeRemoteInput(t, w, authority))
		if _, err := w.svc.UpdateSPIFFE(t.Context(), w.actor, &service.SPIFFEUpdateInput{IdentityID: w.identity.ID().String(), TrustDomain: ptr("prod.example.org")}); err != nil {
			t.Fatalf("UpdateSPIFFE: %v", err)
		}
		rec := w.storedSPIFFE(t).Record()
		if rec.TrustDomain != "prod.example.org" || *rec.BundleEndpointURL != spiffeEndpoint || len(w.spiffeBundles.fetches) != 1 {
			t.Fatalf("stored = %+v, fetches = %v", rec.SPIFFESettings, w.spiffeBundles.fetches)
		}
	})

	t.Run("checks a new TTL against the stored max TTL and a new bundle before storing", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		mustAttachSPIFFE(t, w, spiffeStaticInput(t, w, authority))
		before := w.storedSPIFFE(t).Record()
		id := w.identity.ID().String()
		if _, err := w.svc.UpdateSPIFFE(t.Context(), w.actor, &service.SPIFFEUpdateInput{IdentityID: id, TrustDomain: ptr("other.org"), Policy: service.PolicyInput{TTL: ptr(int64(7201))}}); err == nil {
			t.Fatal("a TTL over the stored max TTL was accepted")
		}
		_, err := w.svc.UpdateSPIFFE(t.Context(), w.actor, &service.SPIFFEUpdateInput{
			IdentityID: id, TrustDomain: ptr("other.org"), TrustBundle: &service.SPIFFETrustBundle{Profile: "static", Bundle: "{}"},
		})
		assertError(t, err, http.StatusBadRequest, `The SPIFFE trust bundle must be a JSON object with a "keys" array`)
		after := w.storedSPIFFE(t).Record()
		if after.TrustDomain != "example.org" || after.Version != before.Version || len(w.events) != 1 {
			t.Fatalf("the config changed: %+v", after)
		}
	})

	t.Run("answers an identity without SPIFFE Auth as a bad request", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.UpdateSPIFFE(t.Context(), w.actor, &service.SPIFFEUpdateInput{IdentityID: w.identity.ID().String(), TrustDomain: ptr("other.org")})
		assertError(t, err, http.StatusBadRequest, "Failed to update SPIFFE Auth")
	})
}

func TestGetSPIFFE(t *testing.T) {
	t.Run("answers the remote config with its endpoint CA cert decrypted after checking Read", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		mustAttachSPIFFE(t, w, spiffeRemoteInput(t, w, authority))
		config, err := w.svc.GetSPIFFE(t.Context(), w.actor, w.identity.ID().String())
		if err != nil {
			t.Fatalf("GetSPIFFE: %v", err)
		}
		if config.TrustBundle.CACert != "ca pem" || config.TrustBundle.EndpointURL != spiffeEndpoint || config.TrustBundle.CachedBundleLastRefreshedAt != nil {
			t.Fatalf("trust bundle = %+v", config.TrustBundle)
		}
		if last := w.checks[len(w.checks)-1]; last.Action != service.ActionRead {
			t.Fatalf("checked %v, want Read", last.Action)
		}
		w.denyAccess = errutil.Forbidden("no")
		if _, err := w.svc.GetSPIFFE(t.Context(), w.actor, w.identity.ID().String()); err == nil {
			t.Fatal("read without the permission")
		}
	})

	t.Run("answers an identity without SPIFFE Auth as a bad request", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.GetSPIFFE(t.Context(), w.actor, w.identity.ID().String())
		assertError(t, err, http.StatusBadRequest, "The identity does not have SPIFFE Auth attached")
	})
}

func TestRevokeSPIFFE(t *testing.T) {
	w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
	id := w.identity.ID().String()
	_, err := w.svc.RevokeSPIFFE(t.Context(), w.actor, id)
	assertError(t, err, http.StatusBadRequest, "The identity does not have SPIFFE auth")

	in := spiffeStaticInput(t, w, authority)
	mustAttachSPIFFE(t, w, in)
	w.denyManage = errutil.Forbidden("no")
	if _, err := w.svc.RevokeSPIFFE(t.Context(), w.actor, id); err == nil || w.storedSPIFFE(t) == nil {
		t.Fatalf("a refused revoke: error = %v, stored = %v", err, w.storedSPIFFE(t))
	}
	w.denyManage = nil
	config, err := w.svc.RevokeSPIFFE(t.Context(), w.actor, id)
	if err != nil {
		t.Fatalf("RevokeSPIFFE: %v", err)
	}
	if w.storedSPIFFE(t) != nil || config.TrustBundle.Bundle != in.TrustBundle.Bundle || len(w.events) != 2 {
		t.Fatalf("stored = %v, config = %+v, events = %d", w.storedSPIFFE(t), config.TrustBundle, len(w.events))
	}
}

func TestRefreshSPIFFEBundle(t *testing.T) {
	t.Run("refetches a remote bundle with the Edit permission and emits no change", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		mustAttachSPIFFE(t, w, spiffeRemoteInput(t, w, authority))
		config, err := w.svc.RefreshSPIFFEBundle(t.Context(), w.actor, w.identity.ID().String())
		if err != nil {
			t.Fatalf("RefreshSPIFFEBundle: %v", err)
		}
		if last := w.checks[len(w.checks)-1]; last.Action != service.ActionEdit {
			t.Fatalf("checked %v, want Edit", last.Action)
		}
		rec := w.storedSPIFFE(t).Record()
		if len(w.spiffeBundles.fetches) != 2 || string(rec.EncryptedCachedBundleJWKS) != "enc:"+w.spiffeBundles.bundle {
			t.Fatalf("fetches = %v, cached = %q", w.spiffeBundles.fetches, rec.EncryptedCachedBundleJWKS)
		}
		if config.TrustBundle.CachedBundleLastRefreshedAt == nil || len(w.events) != 1 {
			t.Fatalf("config = %+v, events = %d", config.TrustBundle, len(w.events))
		}
	})

	t.Run("refuses a static config and an identity without SPIFFE Auth", func(t *testing.T) {
		w, authority := newWorld(t), identityauthtest.NewSPIFFEAuthority(t, "key-1")
		id := w.identity.ID().String()
		_, err := w.svc.RefreshSPIFFEBundle(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have SPIFFE Auth attached")
		mustAttachSPIFFE(t, w, spiffeStaticInput(t, w, authority))
		_, err = w.svc.RefreshSPIFFEBundle(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "Bundle refresh is only applicable to identities with remote SPIFFE Auth configuration")
		if len(w.spiffeBundles.fetches) != 0 {
			t.Fatalf("fetches = %v", w.spiffeBundles.fetches)
		}
	})
}
