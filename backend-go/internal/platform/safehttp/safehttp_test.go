package safehttp

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

// fakeResolver answers from a table and counts lookups per host.
type fakeResolver struct {
	mu      sync.Mutex
	answers map[string][]string
	lookups map[string]int
}

func newFakeResolver(answers map[string][]string) *fakeResolver {
	return &fakeResolver{answers: answers, lookups: map[string]int{}}
}

func (f *fakeResolver) count(host string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lookups[host]
}

func (f *fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lookups[host]++
	ips, ok := f.answers[host]
	if !ok {
		return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
	}
	addrs := make([]netip.Addr, len(ips))
	for i, ip := range ips {
		addrs[i] = netip.MustParseAddr(ip)
	}
	return addrs, nil
}

func discardLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func newGuard(settings Settings, answers map[string][]string) (*Guard, *fakeResolver) {
	resolver := newFakeResolver(answers)
	return NewGuard(discardLogger(), settings, resolver), resolver
}

func requireBadRequest(t *testing.T, err error, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	assert.Equal(t, http.StatusBadRequest, apiErr.Status)
	assert.Equal(t, message, apiErr.Message)
}

func TestIsPrivateIP(t *testing.T) {
	private := []string{
		"0.0.0.0", "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1",
		"224.0.0.1", "255.255.255.255", "192.0.2.1", "198.18.0.1", "240.0.0.1",
		"::", "::1", "fe80::1", "fc00::1", "fd12::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8",
		"2001:db8::1", "2002:7f00:1::", "64:ff9b::7f00:1",
	}
	for _, ip := range private {
		assert.True(t, isPrivateIP(netip.MustParseAddr(ip)), ip)
	}
	for _, ip := range []string{"8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111"} {
		assert.False(t, isPrivateIP(netip.MustParseAddr(ip)), ip)
	}
}

func TestCheckURL(t *testing.T) {
	ctx := context.Background()
	answers := map[string][]string{
		"public.example":      {"93.184.216.34", "2606:2800:220:1::1"},
		"private.example":     {"93.184.216.34", "10.0.0.5"},
		"db.internal":         {"52.1.1.1"},
		"alias-of-db.example": {"52.1.1.1"},
		"empty.example":       {},
	}
	settings := Settings{ReservedHosts: []string{"db.internal"}}

	t.Run("returns every address of a public host from a single lookup", func(t *testing.T) {
		guard, resolver := newGuard(settings, answers)
		pinned, err := guard.CheckURL(ctx, "https://public.example/path", CheckOptions{})
		require.NoError(t, err)
		assert.Equal(t, "public.example", pinned.Hostname)
		assert.Equal(t, "4:93.184.216.34,6:2606:2800:220:1::1", pinned.String())
		assert.Equal(t, 1, resolver.count("public.example"))
	})

	t.Run("refuses a host when any of its addresses is private", func(t *testing.T) {
		guard, _ := newGuard(settings, answers)
		_, err := guard.CheckURL(ctx, "https://private.example", CheckOptions{})
		requireBadRequest(t, err, PrivateAddressRefusedMessage)
	})

	t.Run("refuses private IP literals and local host names", func(t *testing.T) {
		guard, resolver := newGuard(settings, answers)
		for _, rawURL := range []string{
			"http://127.0.0.1/", "http://169.254.169.254/latest/meta-data", "http://[::1]/", "http://[::ffff:127.0.0.1]/",
			"http://localhost:8080", "http://host.docker.internal", "http://localhost./",
		} {
			_, err := guard.CheckURL(ctx, rawURL, CheckOptions{})
			requireBadRequest(t, err, PrivateAddressRefusedMessage)
		}
		assert.Zero(t, resolver.count("localhost"), "a local name is refused without a lookup")
	})

	t.Run("refuses embedded credentials and unparseable URLs", func(t *testing.T) {
		guard, _ := newGuard(settings, answers)
		_, err := guard.CheckURL(ctx, "https://user:pass@public.example", CheckOptions{})
		requireBadRequest(t, err, "URLs with user credentials (e.g., user:pass@) are not allowed")
		_, err = guard.CheckURL(ctx, "not a url", CheckOptions{})
		requireBadRequest(t, err, "Invalid URL")
	})

	t.Run("refuses a host with no addresses", func(t *testing.T) {
		guard, _ := newGuard(settings, answers)
		_, err := guard.CheckURL(ctx, "https://empty.example", CheckOptions{})
		requireBadRequest(t, err, "Could not resolve hostname to any IP address")
	})

	t.Run("refuses a host that resolves to Infisical's own database", func(t *testing.T) {
		guard, _ := newGuard(settings, answers)
		_, err := guard.CheckURL(ctx, "https://alias-of-db.example", CheckOptions{})
		requireBadRequest(t, err, "The host alias-of-db.example belongs to a service that is in-use by Infisical, such as the Infisical database or Redis instance. You cannot use hosts that are in-use by Infisical.")
	})

	t.Run("ALLOW_INTERNAL_IP_CONNECTIONS admits private addresses but still pins and still protects Infisical's hosts", func(t *testing.T) {
		allowing := Settings{AllowInternalIPConnections: true, ReservedHosts: []string{"db.internal"}}
		guard, _ := newGuard(allowing, answers)
		pinned, err := guard.CheckURL(ctx, "https://private.example", CheckOptions{})
		require.NoError(t, err)
		assert.Len(t, pinned.Addrs, 2)

		_, err = guard.CheckURL(ctx, "https://alias-of-db.example", CheckOptions{})
		require.Error(t, err)

		_, err = guard.CheckURL(ctx, "https://private.example", CheckOptions{RequirePublicAddress: true})
		requireBadRequest(t, err, PrivateAddressRefusedMessage)
	})

	t.Run("checks nothing for AllowPrivateIPs or in development mode", func(t *testing.T) {
		guard, resolver := newGuard(settings, answers)
		pinned, err := guard.CheckURL(ctx, "http://127.0.0.1", CheckOptions{AllowPrivateIPs: true})
		require.NoError(t, err)
		assert.Nil(t, pinned)

		dev, _ := newGuard(Settings{IsDevelopmentMode: true}, answers)
		pinned, err = dev.CheckURL(ctx, "http://localhost", CheckOptions{})
		require.NoError(t, err)
		assert.Nil(t, pinned)
		assert.Zero(t, resolver.count("db.internal"))
	})

	t.Run("reuses the lookup of Infisical's hosts within ReservedIPsMaxAge", func(t *testing.T) {
		guard, resolver := newGuard(settings, answers)
		now := time.Now()
		guard.now = func() time.Time { return now }
		for range 3 {
			_, err := guard.CheckURL(ctx, "https://public.example", CheckOptions{ReservedIPsMaxAge: time.Minute})
			require.NoError(t, err)
		}
		assert.Equal(t, 1, resolver.count("db.internal"))

		now = now.Add(2 * time.Minute)
		_, err := guard.CheckURL(ctx, "https://public.example", CheckOptions{ReservedIPsMaxAge: time.Minute})
		require.NoError(t, err)
		assert.Equal(t, 2, resolver.count("db.internal"))
	})

	t.Run("uses the caller's resolver when given", func(t *testing.T) {
		guard, resolver := newGuard(settings, answers)
		pinned, err := guard.CheckURL(ctx, "https://public.example", CheckOptions{
			Resolve: func(context.Context, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("8.8.4.4")}, nil
			},
		})
		require.NoError(t, err)
		assert.Equal(t, "4:8.8.4.4", pinned.String())
		assert.Zero(t, resolver.count("public.example"))
	})
}

func TestCheckHost(t *testing.T) {
	ctx := context.Background()
	answers := map[string][]string{
		"public.example":  {"93.184.216.34"},
		"private.example": {"10.0.0.5"},
		"redis.internal":  {"52.2.2.2"},
		"alias.example":   {"52.2.2.2"},
	}
	settings := Settings{ReservedHosts: []string{"redis.internal"}}

	t.Run("returns the resolved addresses of a public host", func(t *testing.T) {
		guard, _ := newGuard(settings, answers)
		ips, err := guard.CheckHost(ctx, HostCheck{Host: "public.example"})
		require.NoError(t, err)
		assert.Equal(t, []string{"93.184.216.34"}, ips)
	})

	t.Run("refuses private and local hosts with the self-hosting hint", func(t *testing.T) {
		guard, _ := newGuard(settings, answers)
		_, err := guard.CheckHost(ctx, HostCheck{Host: "private.example"})
		requireBadRequest(t, err, "Private IP addresses (private.example) are not allowed. If you are self-hosting, you can allow private IP addresses by setting the ''ALLOW_INTERNAL_IP_CONNECTIONS'' environment variable to 'true' on your instance.")

		_, err = guard.CheckHost(ctx, HostCheck{Host: "localhost", IsDynamicSecret: true})
		requireBadRequest(t, err, "Local host IP addresses (localhost) are not allowed. If you are self-hosting, you can allow local host IP addresses by setting the ''DYNAMIC_SECRET_ALLOW_INTERNAL_IP'' environment variable to 'true' on your instance.")
	})

	t.Run("omits the hint on Cloud", func(t *testing.T) {
		guard, _ := newGuard(Settings{IsCloud: true}, answers)
		_, err := guard.CheckHost(ctx, HostCheck{Host: "10.0.0.1"})
		requireBadRequest(t, err, "Private IP addresses (10.0.0.1) are not allowed.")
	})

	t.Run("refuses Infisical's own hosts even when internal addresses are allowed", func(t *testing.T) {
		guard, _ := newGuard(Settings{DynamicSecretAllowInternalIP: true, ReservedHosts: []string{"redis.internal"}}, answers)
		_, err := guard.CheckHost(ctx, HostCheck{Host: "alias.example"})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "The host alias.example belongs to a service that is in-use by Infisical")

		ips, err := guard.CheckHost(ctx, HostCheck{Host: "private.example"})
		require.NoError(t, err)
		assert.Equal(t, []string{"10.0.0.5"}, ips)
	})

	t.Run("checks nothing for gateways and in development or test mode", func(t *testing.T) {
		guard, _ := newGuard(settings, answers)
		ips, err := guard.CheckHost(ctx, HostCheck{Host: "localhost", IsGateway: true})
		require.NoError(t, err)
		assert.Equal(t, []string{"localhost"}, ips)

		test, _ := newGuard(Settings{IsTestMode: true}, answers)
		ips, err = test.CheckHost(ctx, HostCheck{Host: "10.0.0.1"})
		require.NoError(t, err)
		assert.Equal(t, []string{"10.0.0.1"}, ips)
	})
}

func TestCheckGatewayHost(t *testing.T) {
	ctx := context.Background()
	guard, _ := newGuard(Settings{ReservedHosts: []string{"10.9.9.9"}}, map[string][]string{"gw.internal": {"10.0.0.8"}})

	assert.NoError(t, guard.CheckGatewayHost(ctx, "10.0.0.8"), "a gateway lives on a private network")
	assert.NoError(t, guard.CheckGatewayHost(ctx, "gw.internal"))
	assert.NoError(t, guard.CheckGatewayHost(ctx, "not-registered-yet.example"))

	for _, host := range []string{"127.0.0.1", "169.254.169.254", "0.0.0.0", "::1", "::ffff:10.0.0.1"} {
		err := guard.CheckGatewayHost(ctx, host)
		require.Error(t, err, host)
		assert.Contains(t, err.Error(), "cannot be dialed by Infisical")
	}
	err := guard.CheckGatewayHost(ctx, "10.9.9.9")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "in-use by Infisical")
}

func TestCheckURLAddresses(t *testing.T) {
	ctx := context.Background()
	guard, _ := newGuard(Settings{}, map[string][]string{"public.example": {"93.184.216.34"}, "private.example": {"192.168.0.2"}})

	ips, err := guard.CheckURLAddresses(ctx, "https://public.example/x", false, false)
	require.NoError(t, err)
	assert.Equal(t, []string{"93.184.216.34"}, ips)

	_, err = guard.CheckURLAddresses(ctx, "https://private.example", false, false)
	requireBadRequest(t, err, PrivateAddressRefusedMessage)

	ips, err = guard.CheckURLAddresses(ctx, "https://private.example", false, true)
	require.NoError(t, err)
	assert.Equal(t, []string{"192.168.0.2"}, ips)

	ips, err = guard.CheckURLAddresses(ctx, "http://localhost", true, false)
	require.NoError(t, err)
	assert.Nil(t, ips)
}

// startServer listens on loopback; tests reach it through a made-up host name.
func startServer(t *testing.T, handler http.HandlerFunc) (port string) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	_, port, err := net.SplitHostPort(server.Listener.Addr().String())
	require.NoError(t, err)
	return port
}

func TestClientDo_ConnectsOnlyToTheCheckedAddresses(t *testing.T) {
	var hosts []string
	port := startServer(t, func(w http.ResponseWriter, r *http.Request) {
		hosts = append(hosts, r.Host)
		_, _ = w.Write([]byte("hello"))
	})
	// Internal addresses are allowed so loopback passes the check; the pin still applies.
	guard, resolver := newGuard(Settings{AllowInternalIPConnections: true}, map[string][]string{"hook.example": {"127.0.0.1"}})
	client := NewClient(discardLogger(), guard)

	req := &Request{}
	req.URL = "http://hook.example:" + port + "/x"
	res, err := client.Do(context.Background(), req)
	require.NoError(t, err)
	assert.Equal(t, "hello", string(res.Body))
	assert.Equal(t, []string{"hook.example:" + port}, hosts, "the Host header keeps the name")
	assert.Equal(t, 1, resolver.count("hook.example"), "the dial does not resolve the name a second time")
}

func TestClientDo_RefusesBeforeConnecting(t *testing.T) {
	var hit bool
	port := startServer(t, func(http.ResponseWriter, *http.Request) { hit = true })
	guard, _ := newGuard(Settings{}, map[string][]string{"rebind.example": {"127.0.0.1"}})
	client := NewClient(discardLogger(), guard)

	req := &Request{}
	req.URL = "http://rebind.example:" + port
	_, err := client.Do(context.Background(), req)

	requireBadRequest(t, err, PrivateAddressRefusedMessage)
	assert.False(t, hit)
}

func TestClientDo_DoesNotFollowARedirectToAnInternalAddress(t *testing.T) {
	var internalHit bool
	port := startServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal" {
			internalHit = true
			return
		}
		http.Redirect(w, r, "http://127.0.0.1/internal", http.StatusFound)
	})
	guard, _ := newGuard(Settings{AllowInternalIPConnections: true}, map[string][]string{"hook.example": {"127.0.0.1"}})
	client := NewClient(discardLogger(), guard)

	req := &Request{}
	req.URL = "http://hook.example:" + port
	res, err := client.Do(context.Background(), req)

	require.NoError(t, err)
	assert.Equal(t, http.StatusFound, res.StatusCode)
	assert.False(t, internalHit)
}

func TestClientDo_AddressFamilyUnavailableFails(t *testing.T) {
	port := startServer(t, func(http.ResponseWriter, *http.Request) {})
	guard, _ := newGuard(Settings{AllowInternalIPConnections: true}, map[string][]string{"hook.example": {"127.0.0.1"}})
	client := NewClient(discardLogger(), guard)

	req := &Request{AddressFamily: 6}
	req.URL = "http://hook.example:" + port
	req.NoRetry = true
	_, err := client.Do(context.Background(), req)

	require.Error(t, err)
	assert.Contains(t, err.Error(), "no such host")
}

func TestFetchJWKS(t *testing.T) {
	var userAgent string
	port := startServer(t, func(w http.ResponseWriter, r *http.Request) {
		userAgent = r.Header.Get("User-Agent")
		_, _ = w.Write([]byte(`{"keys":[{"kty":"RSA","kid":"a"}]}`))
	})
	guard, _ := newGuard(Settings{AllowInternalIPConnections: true}, map[string][]string{"issuer.example": {"127.0.0.1"}})
	client := NewClient(discardLogger(), guard)

	keys, err := client.FetchJWKS(context.Background(), "http://issuer.example:"+port+"/jwks", "", 0)
	require.NoError(t, err)
	require.Len(t, keys.Keys, 1)
	assert.JSONEq(t, `{"kty":"RSA","kid":"a"}`, string(keys.Keys[0]))
	assert.Empty(t, userAgent)

	strict, _ := newGuard(Settings{}, map[string][]string{"issuer.example": {"127.0.0.1"}})
	_, err = NewClient(discardLogger(), strict).FetchJWKS(context.Background(), "http://issuer.example:"+port+"/jwks", "", 0)
	requireBadRequest(t, err, PrivateAddressRefusedMessage)
}

func TestOpenStream(t *testing.T) {
	port := startServer(t, func(w http.ResponseWriter, r *http.Request) {
		assert.Empty(t, r.Header.Get("Accept-Encoding"), "nothing asks for a compressed body")
		_, _ = w.Write([]byte(strings.Repeat("x", 4096)))
	})
	guard, _ := newGuard(Settings{AllowInternalIPConnections: true}, map[string][]string{"stream.example": {"127.0.0.1"}})
	client := NewClient(discardLogger(), guard)
	ctx := context.Background()

	_, err := client.OpenStream(ctx, &StreamRequest{Method: http.MethodGet, URL: "http://stream.example:" + port}) //nolint:bodyclose // refused, there is no response
	requireBadRequest(t, err, "Only https:// URLs can be reached.")

	res, err := client.OpenStream(ctx, &StreamRequest{Method: http.MethodGet, URL: "http://stream.example:" + port, AllowHTTP: true, ConnectTimeout: time.Second})
	require.NoError(t, err)
	body, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	require.NoError(t, res.Body.Close())
	assert.Len(t, body, 4096)
}

func TestOpenStream_MaxConnsPerHostIsPerCap(t *testing.T) {
	release := make(chan struct{})
	port := startServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-release
	})
	defer close(release)
	guard, _ := newGuard(Settings{AllowInternalIPConnections: true}, map[string][]string{"stream.example": {"127.0.0.1"}})
	client := NewClient(discardLogger(), guard)
	open := func(ctx context.Context, maxConns int) (*http.Response, error) {
		return client.OpenStream(ctx, &StreamRequest{
			Method: http.MethodGet, URL: "http://stream.example:" + port, AllowHTTP: true, MaxConnsPerHost: maxConns,
		})
	}

	held, err := open(context.Background(), 1)
	require.NoError(t, err)
	defer held.Body.Close()

	waiting, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	_, err = open(waiting, 1) //nolint:bodyclose // the request never gets a connection
	require.ErrorIs(t, err, context.DeadlineExceeded, "the second stream under the same cap waits for the first")

	other, err := open(context.Background(), 2)
	require.NoError(t, err, "a caller with its own cap does not wait on another caller's stream")
	require.NoError(t, other.Body.Close())
}

func TestOpenStream_ConnectTimeout(t *testing.T) {
	// 192.0.2.0/24 is reserved for documentation, so nothing answers the connection attempt.
	guard, _ := newGuard(Settings{AllowInternalIPConnections: true}, map[string][]string{"blackhole.example": {"192.0.2.1"}})
	client := NewClient(discardLogger(), guard)

	//nolint:bodyclose // the connection never completes, there is no response
	_, err := client.OpenStream(context.Background(), &StreamRequest{
		Method: http.MethodGet, URL: "https://blackhole.example", ConnectTimeout: 50 * time.Millisecond,
	})

	require.Error(t, err)
	if !errors.Is(err, ErrStreamConnectTimeout) {
		// A sandbox without a route fails the dial at once instead of hanging.
		t.Skipf("the network refused the connection before the timeout: %v", err)
	}
}

func TestPinURL(t *testing.T) {
	ctx := context.Background()
	single := &PinnedHost{Hostname: "ldap.example", Addrs: []netip.Addr{netip.MustParseAddr("93.184.216.34")}}

	pinned, err := PinURL(ctx, "ldaps://ldap.example:1636/dc=example", single)
	require.NoError(t, err)
	assert.Equal(t, PinnedURL{URL: "ldaps://93.184.216.34:1636/dc=example", VerifyHostname: "ldap.example"}, pinned)

	v6 := &PinnedHost{Hostname: "ldap.example", Addrs: []netip.Addr{netip.MustParseAddr("2606:2800::1")}}
	pinned, err = PinURL(ctx, "ldap://ldap.example", v6)
	require.NoError(t, err)
	assert.Equal(t, "ldap://[2606:2800::1]", pinned.URL)

	pinned, err = PinURL(ctx, "ldap://ldap.example", nil)
	require.NoError(t, err)
	assert.Equal(t, PinnedURL{URL: "ldap://ldap.example"}, pinned, "nothing was checked, so nothing is pinned")

	literal := &PinnedHost{Hostname: "93.184.216.34", Addrs: single.Addrs}
	pinned, err = PinURL(ctx, "ldap://93.184.216.34", literal)
	require.NoError(t, err)
	assert.Empty(t, pinned.VerifyHostname)
}

func TestPickAddress_PrefersAnAddressThatAnswers(t *testing.T) {
	listener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer listener.Close()
	port := listener.Addr().(*net.TCPAddr).Port
	host := &PinnedHost{Hostname: "smb.example", Addrs: []netip.Addr{netip.MustParseAddr("::1"), netip.MustParseAddr("127.0.0.1")}}

	assert.Equal(t, "127.0.0.1", PickAddress(context.Background(), host, port).String())
}

func TestGuardDialContext(t *testing.T) {
	listener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer listener.Close()
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	answers := map[string][]string{"svc.example": {"127.0.0.1"}}

	strict, _ := newGuard(Settings{}, answers)
	_, err = strict.DialContext(context.Background(), "tcp", "svc.example:"+port)
	requireBadRequest(t, err, PrivateAddressRefusedMessage)

	allowing, _ := newGuard(Settings{AllowInternalIPConnections: true}, answers)
	conn, err := allowing.DialContext(context.Background(), "tcp", "svc.example:"+port)
	require.NoError(t, err)
	require.NoError(t, conn.Close())

	conn, err = DialCheckedAddresses([]string{"127.0.0.1"})(context.Background(), "tcp", "anything.example:"+port)
	require.NoError(t, err)
	require.NoError(t, conn.Close())
}

func TestGetFollowingRedirects(t *testing.T) {
	var port string
	port = startServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/start":
			http.Redirect(w, r, "/next", http.StatusFound)
		case "/next":
			_, _ = w.Write([]byte("arrived"))
		case "/to-internal":
			http.Redirect(w, r, "http://internal.example:"+port+"/next", http.StatusFound)
		case "/loop":
			http.Redirect(w, r, "/loop", http.StatusFound)
		case "/no-location":
			w.WriteHeader(http.StatusFound)
		}
	})
	// Only hook.example is allowed as an internal target here: the guard admits loopback, and
	// internal.example resolves to Infisical's own Redis address, which is always refused.
	settings := Settings{AllowInternalIPConnections: true, ReservedHosts: []string{"10.9.9.9"}}
	guard, _ := newGuard(settings, map[string][]string{"hook.example": {"127.0.0.1"}, "internal.example": {"10.9.9.9"}})
	client := NewClient(discardLogger(), guard)
	ctx := context.Background()
	base := "http://hook.example:" + port

	res, err := client.GetFollowingRedirects(ctx, base+"/start", CheckOptions{})
	require.NoError(t, err)
	assert.Equal(t, "arrived", string(res.Body))

	_, err = client.GetFollowingRedirects(ctx, base+"/to-internal", CheckOptions{})
	require.Error(t, err, "every hop is checked")
	assert.Contains(t, err.Error(), "in-use by Infisical")

	_, err = client.GetFollowingRedirects(ctx, base+"/loop", CheckOptions{})
	requireBadRequest(t, err, "Too many redirects (max 10)")

	_, err = client.GetFollowingRedirects(ctx, base+"/no-location", CheckOptions{})
	requireBadRequest(t, err, "Redirect response (302) missing Location header")
}
