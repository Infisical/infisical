package models_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	identityauthtest "github.com/infisical/api/internal/domain/platform/identityauth/testing"
)

const workloadID = "spiffe://example.org/ns/prod/sa/api"

func TestParseSPIFFEBundle(t *testing.T) {
	authority := identityauthtest.NewSPIFFEAuthority(t, "key-1")
	now := time.Now()

	t.Run("verifies a JWT-SVID against the native SPIFFE bundle format", func(t *testing.T) {
		bundle, err := models.ParseSPIFFEBundle(identityauthtest.SPIFFEBundleJSON(t, authority.JWK("jwt-svid")))
		if err != nil {
			t.Fatalf("ParseSPIFFEBundle: %v", err)
		}
		claims, failure := bundle.VerifySVID(authority.SVID(t, workloadID, "infisical", now.Add(time.Minute)), []string{"infisical"}, now)
		if failure != "" || claims["sub"] != workloadID {
			t.Fatalf("VerifySVID = %v, %q", claims, failure)
		}
	})

	t.Run("keeps keys of a plain JWKS and drops keys for other SVID types", func(t *testing.T) {
		for _, use := range []string{"", "sig"} {
			if _, err := models.ParseSPIFFEBundle(identityauthtest.SPIFFEBundleJSON(t, authority.JWK(use))); err != nil {
				t.Fatalf("use %q: %v", use, err)
			}
		}
		_, err := models.ParseSPIFFEBundle(identityauthtest.SPIFFEBundleJSON(t, authority.JWK("x509-svid")))
		if err == nil || err.Error() != "The SPIFFE trust bundle contains no JWT-SVID signing keys. Expected at least one key with \"use\": \"jwt-svid\", as output by `spire-server bundle show -format spiffe`." {
			t.Fatalf("error = %v", err)
		}
	})

	t.Run("refuses what is not a bundle", func(t *testing.T) {
		for input, want := range map[string]string{
			"not json":     "The SPIFFE trust bundle is not valid JSON",
			`["keys"]`:     `The SPIFFE trust bundle must be a JSON object with a "keys" array`,
			`{"keys":"a"}`: `The SPIFFE trust bundle must be a JSON object with a "keys" array`,
		} {
			if _, err := models.ParseSPIFFEBundle(input); err == nil || err.Error() != want {
				t.Fatalf("%s: error = %v, want %q", input, err, want)
			}
		}
	})
}

func TestVerifySVIDRefusals(t *testing.T) {
	authority, other := identityauthtest.NewSPIFFEAuthority(t, "key-1"), identityauthtest.NewSPIFFEAuthority(t, "key-2")
	impostor := identityauthtest.NewSPIFFEAuthority(t, "key-1")
	bundle, err := models.ParseSPIFFEBundle(identityauthtest.SPIFFEBundleJSON(t, authority.JWK("jwt-svid")))
	if err != nil {
		t.Fatalf("ParseSPIFFEBundle: %v", err)
	}
	now := time.Now()
	valid := now.Add(time.Minute)
	for name, tc := range map[string]struct{ token, want string }{
		"expired":           {authority.SVID(t, workloadID, "infisical", now.Add(-time.Minute)), models.SVIDExpired},
		"another audience":  {authority.SVID(t, workloadID, "vault", valid), models.SVIDAudienceInvalid},
		"unknown key":       {other.SVID(t, workloadID, "infisical", valid), models.SVIDNoMatchingKey},
		"forged signature":  {impostor.SVID(t, workloadID, "infisical", valid), models.SVIDSignatureInvalid},
		"not a token":       {"svid", models.SVIDVerificationError},
		"unsigned (none)":   {"eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.", models.SVIDVerificationError},
		"symmetric (HS256)": {"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln", models.SVIDVerificationError},
	} {
		if claims, failure := bundle.VerifySVID(tc.token, []string{"infisical"}, now); failure != tc.want || claims != nil {
			t.Errorf("%s: VerifySVID = %v, %q, want %q", name, claims, failure, tc.want)
		}
	}
}

func spiffeAuth(t *testing.T, s *models.SPIFFESettings) *models.SPIFFEAuth {
	t.Helper()
	return models.NewSPIFFEAuth(uuid.NewString(), identityauthtest.NewPolicy(t), s, time.Now())
}

func TestSPIFFEAuthAllowsSVID(t *testing.T) {
	a := spiffeAuth(t, &models.SPIFFESettings{
		TrustDomain: "example.org", AllowedSPIFFEIDs: "spiffe://example.org/ns/prod/**, spiffe://example.org/ci",
		AllowedAudiences: "infisical, vault", ConfigurationType: models.SPIFFEProfileStatic,
	})
	for subject, want := range map[any]bool{
		workloadID:                           true,
		"spiffe://example.org/ci":            true,
		"spiffe://example.org/ns/dev/sa/api": false,
		"spiffe://other.org/ns/prod/sa/api":  false,
		"https://example.org/ns/prod/sa/api": false,
		"":                                   false,
		42:                                   false,
	} {
		if got := a.AllowsSVID(map[string]any{"sub": subject}); got != want {
			t.Errorf("AllowsSVID(%v) = %v, want %v", subject, got, want)
		}
	}
	if a.AllowsSVID(map[string]any{}) {
		t.Error("an SVID without a subject was allowed")
	}
	if got := a.AllowedAudiences(); len(got) != 2 || got[0] != "infisical" || got[1] != "vault" {
		t.Errorf("AllowedAudiences = %v", got)
	}
}

func TestSPIFFEAuthIsCachedBundleFresh(t *testing.T) {
	now := time.Now()
	cached := func(age time.Duration, hint int, bundle []byte) *models.SPIFFEAuth {
		rec := spiffeAuth(t, &models.SPIFFESettings{ConfigurationType: models.SPIFFEProfileHTTPSWebBundle, BundleRefreshHintSeconds: hint}).Record()
		refreshedAt := now.Add(-age)
		rec.EncryptedCachedBundleJWKS, rec.CachedBundleLastRefreshedAt = bundle, &refreshedAt
		return models.RestoreSPIFFEAuth(&rec)
	}
	for name, tc := range map[string]struct {
		auth *models.SPIFFEAuth
		want bool
	}{
		"younger than the hint":         {cached(4*time.Minute, 300, []byte("b")), true},
		"older than the hint":           {cached(6*time.Minute, 300, []byte("b")), false},
		"no hint falls back to an hour": {cached(59*time.Minute, 0, []byte("b")), true},
		"no hint, older than an hour":   {cached(61*time.Minute, 0, []byte("b")), false},
		"nothing cached":                {cached(time.Second, 300, nil), false},
		"never fetched":                 {spiffeAuth(t, &models.SPIFFESettings{ConfigurationType: models.SPIFFEProfileHTTPSWebBundle}), false},
	} {
		if got := tc.auth.IsCachedBundleFresh(now); got != tc.want {
			t.Errorf("%s: IsCachedBundleFresh = %v, want %v", name, got, tc.want)
		}
	}
}
