package handler

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	identityauthtest "github.com/infisical/api/internal/domain/platform/identityauth/testing"
	"github.com/infisical/api/internal/platform/errutil"
)

func invalidMessage(t *testing.T, err error) string {
	t.Helper()
	var invalid *errutil.ValidationError
	if !errors.As(err, &invalid) || len(invalid.Issues) != 1 {
		t.Fatalf("error = %v, want one validation issue", err)
	}
	return invalid.Issues[0].Message
}

func TestNormalizeSPIFFEFields(t *testing.T) {
	domain, ids, audiences := " example.org ", "spiffe://example.org/a ,spiffe://example.org/b,, ", " infisical,vault "
	if err := normalizeSPIFFEFields(&domain, &ids, &audiences); err != nil {
		t.Fatalf("normalizeSPIFFEFields: %v", err)
	}
	if domain != "example.org" || ids != "spiffe://example.org/a, spiffe://example.org/b" || audiences != "infisical, vault" {
		t.Fatalf("normalized = %q, %q, %q", domain, ids, audiences)
	}
	if err := normalizeSPIFFEFields(nil, nil, nil); err != nil {
		t.Fatalf("fields left out of an update: %v", err)
	}
	for _, tc := range []struct{ domain, ids, audiences, want string }{
		{" ", "a", "b", "Trust domain is required"},
		{"-example.org", "a", "b", "Invalid trust domain format"},
		{"example.org/path", "a", "b", "Invalid trust domain format"},
		{"example.org", "  ", "b", "At least one SPIFFE ID pattern is required"},
		{"example.org", "a", "", "At least one audience is required"},
	} {
		if got := invalidMessage(t, normalizeSPIFFEFields(&tc.domain, &tc.ids, &tc.audiences)); got != tc.want {
			t.Errorf("%+v: message = %q", tc, got)
		}
	}
}

func TestSPIFFETrustBundleInput(t *testing.T) {
	parse := func(body string) (*service.SPIFFETrustBundle, error) {
		var in spiffeTrustBundleInput
		if err := json.Unmarshal([]byte(body), &in); err != nil {
			t.Fatalf("unmarshal %s: %v", body, err)
		}
		return in.trustBundle()
	}

	got, err := parse(`{"profile":"static","bundle":"{}","endpointUrl":"ignored"}`)
	if err != nil || *got != (service.SPIFFETrustBundle{Profile: "static", Bundle: "{}"}) {
		t.Fatalf("static = %+v, %v", got, err)
	}
	got, err = parse(`{"profile":"https_web_bundle","endpointUrl":" https://spire.example.org/bundle "}`)
	want := service.SPIFFETrustBundle{Profile: "https_web_bundle", EndpointURL: "https://spire.example.org/bundle", RefreshHintSeconds: 3600}
	if err != nil || *got != want {
		t.Fatalf("remote = %+v, %v", got, err)
	}
	got, err = parse(`{"profile":"https_web_bundle","endpointUrl":"https://spire.example.org","caCert":"pem","refreshHintSeconds":0}`)
	if err != nil || got.CACert != "pem" || got.RefreshHintSeconds != 0 {
		t.Fatalf("remote = %+v, %v", got, err)
	}

	for body, want := range map[string]string{
		`{"profile":"static"}`:                                                             "Required",
		`{"profile":"static","bundle":""}`:                                                 "String must contain at least 1 character(s)",
		`{"profile":"https_web_bundle"}`:                                                   "Required",
		`{"profile":"https_web_bundle","endpointUrl":"spire"}`:                             "Invalid url",
		`{"profile":"https_web_bundle","endpointUrl":"http://spire"}`:                      "Bundle endpoint URL must use HTTPS",
		`{"profile":"https_web_bundle","endpointUrl":"https://s","refreshHintSeconds":-1}`: "Number must be greater than or equal to 0",
		`{"profile":"x509","bundle":"{}"}`:                                                 "Invalid discriminator value. Expected 'static' | 'https_web_bundle'",
		`{"bundle":"{}"}`:                                                                  "Invalid discriminator value. Expected 'static' | 'https_web_bundle'",
	} {
		_, err := parse(body)
		if got := invalidMessage(t, err); got != want {
			t.Errorf("%s: message = %q, want %q", body, got, want)
		}
	}
}

func TestSPIFFEAuthResponse(t *testing.T) {
	encode := func(bundle service.SPIFFETrustBundle) map[string]any {
		auth := models.NewSPIFFEAuth(uuid.NewString(), identityauthtest.NewPolicy(t), &models.SPIFFESettings{
			TrustDomain: "example.org", AllowedSPIFFEIDs: "spiffe://example.org/**", AllowedAudiences: "infisical",
			ConfigurationType: bundle.Profile, EncryptedCABundleJWKS: []byte("secret"),
		}, time.Now())
		raw, err := json.Marshal(toSPIFFEAuthRes(&service.SPIFFEConfig{Auth: auth, TrustBundle: bundle}))
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		var res map[string]any
		_ = json.Unmarshal(raw, &res)
		return res
	}

	static := encode(service.SPIFFETrustBundle{Profile: "static", Bundle: "{}"})
	if distribution := static["trustBundleDistribution"].(map[string]any); len(distribution) != 2 || distribution["bundle"] != "{}" {
		t.Fatalf("static distribution = %v", distribution)
	}
	for _, key := range []string{"encryptedCaBundleJwks", "configurationType", "bundleEndpointUrl"} {
		if _, present := static[key]; present {
			t.Errorf("the response has %s", key)
		}
	}

	remote := encode(service.SPIFFETrustBundle{Profile: "https_web_bundle", EndpointURL: "https://s"})["trustBundleDistribution"].(map[string]any)
	if len(remote) != 5 || remote["cachedBundleLastRefreshedAt"] != nil || remote["caCert"] != "" || remote["refreshHintSeconds"] != float64(0) || remote["endpointUrl"] != "https://s" {
		t.Fatalf("remote distribution = %v", remote)
	}
}
