package egress_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/egress"
)

func TestIsInternal_ClassifiesAddresses(t *testing.T) {
	internal := []string{
		"127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
		"::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a00:1",
	}
	public := []string{"8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"}

	for _, ip := range internal {
		if !egress.IsInternal(netip.MustParseAddr(ip)) {
			t.Errorf("%s must be internal", ip)
		}
	}
	for _, ip := range public {
		if egress.IsInternal(netip.MustParseAddr(ip)) {
			t.Errorf("%s must be public", ip)
		}
	}
}

func TestHTTPClient_RefusesInternalAddressAtConnect(t *testing.T) {
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits++ }))
	defer srv.Close()

	_, err := egress.Policy{AllowInternal: false}.HTTPClient(5 * time.Second).Get(srv.URL)

	if !errors.Is(err, egress.ErrBlocked) || hits != 0 {
		t.Fatalf("err=%v hits=%d, want ErrBlocked and no request sent", err, hits)
	}
}

func TestHTTPClient_RefusesRedirectToInternalAddress(t *testing.T) {
	hits := 0
	internal := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits++ }))
	defer internal.Close()

	// The first hop is allowed (stands in for a public host); the hop it redirects to is not.
	first := egress.Policy{AllowInternal: true}.HTTPClient(5 * time.Second)
	blocked := egress.Policy{AllowInternal: false}.HTTPClient(5 * time.Second)
	hop := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, internal.URL, http.StatusFound)
	}))
	defer hop.Close()

	if res, err := first.Get(hop.URL); err != nil {
		t.Fatalf("allowed policy must follow the redirect: %v", err)
	} else {
		res.Body.Close()
	}
	before := hits
	_, err := blocked.Get(hop.URL)

	if !errors.Is(err, egress.ErrBlocked) || hits != before {
		t.Fatalf("err=%v hits=%d (before %d), want ErrBlocked and no new request", err, hits, before)
	}
}

func TestHTTPClient_RefusesCredentialsInURL(t *testing.T) {
	_, err := egress.Policy{AllowInternal: true}.HTTPClient(time.Second).Get("http://user:pass@127.0.0.1:1/")
	if err == nil || errors.Is(err, egress.ErrBlocked) {
		t.Fatalf("want a credentials error, got %v", err)
	}
}

func TestDialContext_AllowsInternalWhenPolicyPermits(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer srv.Close()

	conn, err := egress.Policy{AllowInternal: true}.DialContext(t.Context(), "tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()

	if _, err := (egress.Policy{AllowInternal: false}).DialContext(t.Context(), "tcp", srv.Listener.Addr().String()); !errors.Is(err, egress.ErrBlocked) {
		t.Fatalf("want ErrBlocked, got %v", err)
	}
}
