package clients

import (
	"context"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/egress"
)

func TestSPIFFEBundlesFetchBundle(t *testing.T) {
	body, status := `{"keys":[]}`, http.StatusOK
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	defer server.Close()
	caCert := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))
	dial := (&net.Dialer{}).DialContext
	bundles := &SPIFFEBundles{HTTP: &http.Client{Transport: &http.Transport{DialContext: dial}}, Dial: dial}

	got, err := bundles.FetchBundle(t.Context(), server.URL, caCert)
	if err != nil || got != body {
		t.Fatalf("FetchBundle = %q, %v", got, err)
	}
	// Without the CA certificate the endpoint's certificate is not trusted.
	if _, err := bundles.FetchBundle(t.Context(), server.URL, ""); err == nil {
		t.Fatal("fetched from an endpoint with an untrusted certificate")
	}
	if _, err := bundles.FetchBundle(t.Context(), server.URL, "not a certificate"); err == nil {
		t.Fatal("accepted a CA certificate that is not PEM")
	}

	status = http.StatusNotFound
	if _, err := bundles.FetchBundle(t.Context(), server.URL, caCert); err == nil || err.Error() != "Request failed with status code 404" {
		t.Fatalf("error = %v", err)
	}
	status, body = http.StatusOK, strings.Repeat("a", maxSPIFFEBundleBytes+1)
	if _, err := bundles.FetchBundle(t.Context(), server.URL, caCert); err == nil || err.Error() != "maxContentLength size of 1048576 exceeded" {
		t.Fatalf("error = %v", err)
	}
}

func TestSPIFFEBundlesRefusesInternalEndpoints(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("the internal endpoint was reached")
	}))
	defer server.Close()
	policy := egress.Policy{}
	bundles := &SPIFFEBundles{HTTP: policy.HTTPClient(time.Second), Dial: policy.DialContext}
	caCert := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))
	for _, ca := range []string{"", caCert} {
		if _, err := bundles.FetchBundle(t.Context(), server.URL, ca); !errors.Is(err, service.ErrSPIFFEEndpointRefused) {
			t.Fatalf("error = %v, want ErrSPIFFEEndpointRefused", err)
		}
	}
}

type spiffeKeyMissKeys struct {
	held map[string]time.Duration
	err  error
}

func (k *spiffeKeyMissKeys) SetItemWithExpiryNX(_ context.Context, key string, expiry time.Duration, _ string) (bool, error) {
	if k.err != nil {
		return false, k.err
	}
	if _, held := k.held[key]; held {
		return false, nil
	}
	k.held[key] = expiry
	return true, nil
}

func TestSPIFFEKeyMissesClaimRefresh(t *testing.T) {
	keys := &spiffeKeyMissKeys{held: map[string]time.Duration{}}
	misses := &SPIFFEKeyMisses{Keys: keys, Logger: slog.New(slog.DiscardHandler)}
	configID, other := uuid.NewString(), uuid.NewString()

	if !misses.ClaimRefresh(t.Context(), configID) || misses.ClaimRefresh(t.Context(), configID) {
		t.Fatal("want the first claim of a config to win and the second to lose")
	}
	if keys.held["spiffe-kid-miss-refresh:"+configID] != 30*time.Second {
		t.Fatalf("held = %v", keys.held)
	}
	if !misses.ClaimRefresh(t.Context(), other) {
		t.Fatal("another config's cooldown was held")
	}
	keys.err = errors.New("redis down")
	if misses.ClaimRefresh(t.Context(), uuid.NewString()) {
		t.Fatal("a claim that could not be recorded was granted")
	}
}
