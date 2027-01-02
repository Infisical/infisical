package service_test

import (
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	machineidentitytest "github.com/infisical/api/internal/domain/platform/machineidentity/testing"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/iputil"
)

type universalAuthHarness struct {
	*harness
	universalAuths *machineidentitytest.FakeUniversalAuthStore
	secrets        *machineidentitytest.FakeClientSecretStore
	lockouts       *store.LockoutCache
	svc            *service.UniversalAuth
	config         *models.UniversalAuth
}

func newUniversalAuthHarness(t *testing.T, lockout models.LockoutPolicyRecord, clientSecretTrustedIPs []iputil.TrustedIP) *universalAuthHarness {
	t.Helper()
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	h := &universalAuthHarness{harness: newHarness(t)}
	clock := func() time.Time { return h.now }
	h.secrets = machineidentitytest.NewFakeClientSecretStore(clock)
	h.universalAuths = machineidentitytest.NewFakeUniversalAuthStore(h.secrets)
	h.lockouts = store.NewLockoutCache(h.ks, h.logger)
	anywhere, err := models.ParseTrustedIPs([]string{"0.0.0.0/0"}, true, models.TrustedIPsSubjectAccessToken)
	if err != nil {
		t.Fatal(err)
	}
	if clientSecretTrustedIPs == nil {
		clientSecretTrustedIPs = anywhere
	}
	config := models.NewUniversalAuth(h.identity.ID(), policy(t, models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 3600, TrustedIPs: anywhere}), clientSecretTrustedIPs, lockout, h.now)
	if h.config, err = h.universalAuths.Insert(t.Context(), config); err != nil {
		t.Fatal(err)
	}
	h.svc = service.NewUniversalAuth(h.logger, service.UniversalAuthDeps{
		UniversalAuths: h.universalAuths, ClientSecrets: h.secrets,
		ClientSecretUsage: store.NewClientSecretUsageDebounceCache(h.ks), Lockouts: h.lockouts,
		Login: h.login, Now: clock,
	})
	return h
}

func (h *universalAuthHarness) newSecret(t *testing.T, numUsesLimit, ttlSeconds int64) (*models.ClientSecret, string) {
	t.Helper()
	secret, plain, err := models.GenerateClientSecret(models.GenerateClientSecretInput{
		UniversalAuthID: h.config.ID(), NumUsesLimit: numUsesLimit, TTLSeconds: ttlSeconds, SaltRounds: 4,
	}, h.now)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := h.secrets.Insert(t.Context(), secret)
	if err != nil {
		t.Fatal(err)
	}
	return stored, plain
}

func (h *universalAuthHarness) loginWith(t *testing.T, clientID, secret string) (*service.UniversalAuthLogin, error) {
	t.Helper()
	return h.svc.Login(t.Context(), service.UniversalAuthLoginInput{ClientID: clientID, ClientSecret: secret, IPAddress: "10.0.0.1"})
}

func (h *universalAuthHarness) storedSecret(t *testing.T, id string) models.ClientSecretRecord {
	t.Helper()
	secret, err := h.secrets.FindByID(t.Context(), id, h.config.ID(), true)
	if err != nil || secret == nil {
		t.Fatalf("client secret %s: %v, %v", id, secret, err)
	}
	return secret.Record()
}

func assertRefusal(t *testing.T, err error, message, reasonCode string, namesIdentity bool) {
	t.Helper()
	assertError(t, err, 401, message)
	details := models.LoginRefusalOf(err)
	if details == nil || details.ReasonCode != reasonCode || (details.IdentityID != "") != namesIdentity {
		t.Fatalf("refusal details = %+v, want reason %s", details, reasonCode)
	}
}

var noLockout = models.LockoutPolicyRecord{}

func TestUniversalAuthLoginIssuesTokenAndCountsUse(t *testing.T) {
	h := newUniversalAuthHarness(t, noLockout, nil)
	secret, plain := h.newSecret(t, 0, 0)

	login, err := h.loginWith(t, h.config.ClientID(), plain)
	if err != nil {
		t.Fatal(err)
	}
	if login.Identity.ID() != h.identity.ID() || login.ClientSecret.ID() != secret.ID() || login.UniversalAuth.ID() != h.config.ID() {
		t.Fatalf("login = %+v", login)
	}
	if login.Issued.AccessToken == "" || login.Issued.Token.TTL() != 600 || login.Issued.Token.MaxTTL() != 3600 {
		t.Fatalf("issued = %+v", login.Issued)
	}
	if got := login.Issued.Token.ClientSecretID(); got == nil || *got != secret.ID() {
		t.Fatalf("token client secret = %v", got)
	}
	if uses := h.storedSecret(t, secret.ID()).NumUses; uses != 1 {
		t.Fatalf("uses = %d, want 1", uses)
	}

	// An unlimited secret counts at most one use per debounce window.
	if _, err := h.loginWith(t, h.config.ClientID(), plain); err != nil {
		t.Fatal(err)
	}
	if uses := h.storedSecret(t, secret.ID()).NumUses; uses != 1 {
		t.Fatalf("uses after debounced login = %d, want 1", uses)
	}
}

func TestUniversalAuthLoginCountsEveryUseOfLimitedSecret(t *testing.T) {
	h := newUniversalAuthHarness(t, noLockout, nil)
	secret, plain := h.newSecret(t, 2, 0)

	for range 2 {
		if _, err := h.loginWith(t, h.config.ClientID(), plain); err != nil {
			t.Fatal(err)
		}
	}
	if uses := h.storedSecret(t, secret.ID()).NumUses; uses != 2 {
		t.Fatalf("uses = %d, want 2", uses)
	}

	_, err := h.loginWith(t, h.config.ClientID(), plain)
	if err == nil {
		t.Fatal("third login of a secret limited to 2 uses succeeded")
	}
	if models.LoginRefusalOf(err) == nil {
		t.Fatalf("err = %v, want a login refusal", err)
	}
}

func TestUniversalAuthLoginRefusals(t *testing.T) {
	t.Run("unknown client id names no identity", func(t *testing.T) {
		h := newUniversalAuthHarness(t, noLockout, nil)
		_, plain := h.newSecret(t, 0, 0)
		_, err := h.loginWith(t, "3f0c9d0e-5a0b-4d57-9d0a-5b1f0a2f6c11", plain)
		assertRefusal(t, err, "Invalid credentials", "client_id_not_found", false)
	})

	t.Run("wrong secret", func(t *testing.T) {
		h := newUniversalAuthHarness(t, noLockout, nil)
		secret, plain := h.newSecret(t, 0, 0)
		_, err := h.loginWith(t, h.config.ClientID(), plain[:len(plain)-1]+"x")
		assertRefusal(t, err, "Invalid credentials", "invalid_client_secret", true)
		if uses := h.storedSecret(t, secret.ID()).NumUses; uses != 0 {
			t.Fatalf("uses = %d, want 0", uses)
		}
	})

	t.Run("untrusted client ip", func(t *testing.T) {
		trusted, err := models.ParseTrustedIPs([]string{"192.168.1.0/24"}, true, models.TrustedIPsSubjectAccessToken)
		if err != nil {
			t.Fatal(err)
		}
		h := newUniversalAuthHarness(t, noLockout, trusted)
		_, plain := h.newSecret(t, 0, 0)
		_, err = h.loginWith(t, h.config.ClientID(), plain)
		assertError(t, err, 403, "You are not allowed to access this resource from the current IP address")
	})

	t.Run("expired secret is revoked", func(t *testing.T) {
		h := newUniversalAuthHarness(t, noLockout, nil)
		secret, plain := h.newSecret(t, 0, 60)
		h.now = h.now.Add(61 * time.Second)
		_, err := h.loginWith(t, h.config.ClientID(), plain)
		assertRefusal(t, err, "Access denied due to expired client secret", "client_secret_expired", true)
		if !h.storedSecret(t, secret.ID()).Revoked {
			t.Fatal("expired secret was not revoked")
		}
	})
}

func TestUniversalAuthLockout(t *testing.T) {
	lockout := models.LockoutPolicyRecord{Enabled: true, Threshold: 2, DurationSeconds: 300, CounterResetSeconds: 30}
	const locked = "This identity auth method is temporarily locked, please try again later"

	t.Run("locks after the threshold and refuses the right secret", func(t *testing.T) {
		h := newUniversalAuthHarness(t, lockout, nil)
		_, plain := h.newSecret(t, 0, 0)
		for range 2 {
			_, err := h.loginWith(t, h.config.ClientID(), "wrong")
			assertRefusal(t, err, "Invalid credentials", "invalid_client_secret", true)
		}
		_, err := h.loginWith(t, h.config.ClientID(), plain)
		assertRefusal(t, err, locked, "temporarily_locked", true)

		h.now = h.now.Add(301 * time.Second)
		if _, err := h.loginWith(t, h.config.ClientID(), plain); err != nil {
			t.Fatalf("login after the lockout ended: %v", err)
		}
	})

	t.Run("a successful login clears the failure count", func(t *testing.T) {
		h := newUniversalAuthHarness(t, lockout, nil)
		_, plain := h.newSecret(t, 0, 0)
		if _, err := h.loginWith(t, h.config.ClientID(), "wrong"); err == nil {
			t.Fatal("wrong secret logged in")
		}
		if _, err := h.loginWith(t, h.config.ClientID(), plain); err != nil {
			t.Fatal(err)
		}
		state, err := h.lockouts.Find(t.Context(), h.config.LockoutSelector())
		if err != nil || state != nil {
			t.Fatalf("lockout state = %+v, %v; want none", state, err)
		}
	})

	t.Run("a disabled policy never counts", func(t *testing.T) {
		h := newUniversalAuthHarness(t, noLockout, nil)
		if _, err := h.loginWith(t, h.config.ClientID(), "wrong"); err == nil {
			t.Fatal("wrong secret logged in")
		}
		state, err := h.lockouts.Find(t.Context(), h.config.LockoutSelector())
		if err != nil || state != nil {
			t.Fatalf("lockout state = %+v, %v; want none", state, err)
		}
	})
}
