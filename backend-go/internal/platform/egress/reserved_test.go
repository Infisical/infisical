package egress_test

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"

	"github.com/infisical/api/internal/platform/egress"
)

type fakeResolver struct {
	answers map[string][]netip.Addr
	lookups int
}

func (f *fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	f.lookups++
	addrs, ok := f.answers[host]
	if !ok {
		return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
	}
	return addrs, nil
}

func loopbackServer(t *testing.T) (address string, hits *int) {
	t.Helper()
	hits = new(int)
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { *hits++ }))
	t.Cleanup(srv.Close)
	return srv.Listener.Addr().String(), hits
}

func TestDialContext_RefusesReservedHostEvenWhenInternalIsAllowed(t *testing.T) {
	address, _ := loopbackServer(t)
	resolver := &fakeResolver{answers: map[string][]netip.Addr{"db.internal": {netip.MustParseAddr("127.0.0.1")}}}
	policy := egress.Policy{AllowInternal: true, Reserved: egress.NewReservedHosts([]string{"", "db.internal"}, resolver)}

	_, err := policy.DialContext(t.Context(), "tcp", address)
	if !errors.Is(err, egress.ErrReserved) || errors.Is(err, egress.ErrBlocked) {
		t.Fatalf("want ErrReserved, got %v", err)
	}

	_, err = policy.DialContext(t.Context(), "tcp", address)
	if !errors.Is(err, egress.ErrReserved) || resolver.lookups != 1 {
		t.Fatalf("err=%v lookups=%d, want ErrReserved from the held answer", err, resolver.lookups)
	}
}

func TestDialContext_AllowsHostsThatAreNotReserved(t *testing.T) {
	address, _ := loopbackServer(t)
	policy := egress.Policy{AllowInternal: true, Reserved: egress.NewReservedHosts([]string{"10.9.9.9"}, &fakeResolver{})}

	conn, err := policy.DialContext(t.Context(), "tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
}

func TestDialContext_RefusesWhenReservedHostsCannotBeResolved(t *testing.T) {
	address, hits := loopbackServer(t)
	policy := egress.Policy{AllowInternal: true, Reserved: egress.NewReservedHosts([]string{"gone.internal"}, &fakeResolver{})}

	_, err := policy.DialContext(t.Context(), "tcp", address)
	if err == nil || errors.Is(err, egress.ErrReserved) || *hits != 0 {
		t.Fatalf("err=%v hits=%d, want a resolution error and no connection", err, *hits)
	}
}

func TestDialContext_InternalCheckRunsBeforeReserved(t *testing.T) {
	address, _ := loopbackServer(t)
	policy := egress.Policy{Reserved: egress.NewReservedHosts([]string{"127.0.0.1"}, &fakeResolver{})}

	if _, err := policy.DialContext(t.Context(), "tcp", address); !errors.Is(err, egress.ErrBlocked) {
		t.Fatalf("want ErrBlocked, got %v", err)
	}
}

func TestDialContext_AllowPrivateStillRefusesLoopbackAndLinkLocal(t *testing.T) {
	address, hits := loopbackServer(t)
	policy := egress.Policy{AllowPrivate: true}

	if _, err := policy.DialContext(t.Context(), "tcp", address); !errors.Is(err, egress.ErrBlocked) || *hits != 0 {
		t.Fatalf("loopback: want ErrBlocked, got %v", err)
	}
	if _, err := policy.DialContext(t.Context(), "tcp", "169.254.169.254:80"); !errors.Is(err, egress.ErrBlocked) {
		t.Fatalf("link-local: want ErrBlocked, got %v", err)
	}
}

func TestWithMaxResponseBytes_OverridesTheDefaultCap(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(make([]byte, 2048))
	}))
	t.Cleanup(srv.Close)
	client := egress.Policy{AllowInternal: true}.HTTPClient(0)

	read := func(limit int64) error {
		req, err := http.NewRequestWithContext(egress.WithMaxResponseBytes(t.Context(), limit), http.MethodGet, srv.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		_, err = io.Copy(io.Discard, res.Body)
		return err
	}

	if err := read(1024); !errors.Is(err, egress.ErrResponseTooLarge) {
		t.Fatalf("want ErrResponseTooLarge, got %v", err)
	}
	if err := read(2048); err != nil {
		t.Fatalf("a body of exactly the cap is read whole: %v", err)
	}
}
