package tunnel

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/pki"
	"github.com/infisical/api/internal/platform/errutil"
)

func identity(b []byte) ([]byte, error) { return b, nil }

type fakeKeys struct {
	mu     sync.Mutex
	values map[string]string
}

func newFakeKeys() *fakeKeys { return &fakeKeys{values: map[string]string{}} }

func (f *fakeKeys) SetItemWithExpiry(_ context.Context, key string, _ time.Duration, value string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.values[key] = value
	return nil
}

func (f *fakeKeys) GetItemsPrimary(_ context.Context, keys []string) ([]*string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]*string, len(keys))
	for i, key := range keys {
		if value, ok := f.values[key]; ok {
			out[i] = &value
		}
	}
	return out, nil
}

func (f *fakeKeys) ClaimLeastLoaded(_ context.Context, keys []string, bases []int64, _ time.Duration) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	best, bestScore := -1, int64(0)
	for i, key := range keys {
		reserved, _ := strconv.ParseInt(f.values[key], 10, 64)
		if score := bases[i] + reserved; best < 0 || score < bestScore {
			best, bestScore = i, score
		}
	}
	reserved, _ := strconv.ParseInt(f.values[keys[best]], 10, 64)
	f.values[keys[best]] = strconv.FormatInt(reserved+1, 10)
	return best + 1, nil
}

func (f *fakeKeys) DecrementByOrDelete(_ context.Context, key string) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	reserved, _ := strconv.ParseInt(f.values[key], 10, 64)
	if reserved <= 1 {
		delete(f.values, key)
		return 0, nil
	}
	f.values[key] = strconv.FormatInt(reserved-1, 10)
	return reserved - 1, nil
}

type fixture struct {
	server *pki.GatewayServerCredentials
	client *pki.GatewayClientCredentials
}

func newFixture(t *testing.T, gatewayID string) fixture {
	t.Helper()
	now := time.Now()
	stored, err := pki.GenerateOrgGatewayCA(now, "org-1", identity)
	if err != nil {
		t.Fatal(err)
	}
	cas, err := pki.DecryptOrgGatewayCA(stored, identity)
	if err != nil {
		t.Fatal(err)
	}
	server, err := pki.IssueGatewayServerCredentials(now, "org-1", gatewayID, nil, cas)
	if err != nil {
		t.Fatal(err)
	}
	client, err := pki.IssueGatewayClientCredentials(now, pki.GatewayClientRequest{
		OrgID: "org-1", GatewayID: gatewayID, ActorType: "platform", TTL: time.Minute,
	}, cas)
	if err != nil {
		t.Fatal(err)
	}
	return fixture{server: server, client: client}
}

func (f fixture) serverTLS(t *testing.T) *tls.Config {
	t.Helper()
	certificate, err := tls.X509KeyPair([]byte(f.server.ServerCertificate), []byte(f.server.ServerPrivateKey))
	if err != nil {
		t.Fatal(err)
	}
	clients := x509.NewCertPool()
	clients.AppendCertsFromPEM([]byte(f.server.ClientCertificateChain))
	return &tls.Config{
		Certificates: []tls.Certificate{certificate}, ClientCAs: clients, ClientAuth: tls.RequireAndVerifyClientCert,
		NextProtos: []string{"infisical-health", "infisical-http-proxy"},
	}
}

// serveGateway answers each tunnel with its negotiated ALPN protocol and the first line it read.
func serveGateway(t *testing.T, listener net.Listener, cfg *tls.Config, wrapRelay *tls.Config) {
	t.Helper()
	go func() {
		for {
			raw, err := listener.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				if wrapRelay != nil {
					relay := tls.Server(conn, wrapRelay)
					if relay.Handshake() != nil {
						return
					}
					conn = relay
				}
				gateway := tls.Server(conn, cfg)
				if gateway.Handshake() != nil {
					return
				}
				line, _ := bufio.NewReader(gateway).ReadString('\n')
				_, _ = io.WriteString(gateway, gateway.ConnectionState().NegotiatedProtocol+"|"+line)
			}(raw)
		}
	}()
}

func listen(t *testing.T) net.Listener {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	return listener
}

func newTestClient(keys *fakeKeys) *Client {
	dialer := &net.Dialer{}
	return NewClient(slog.New(slog.DiscardHandler), &Deps{Direct: dialer, Relay: dialer, Load: NewLoadCache(slog.New(slog.DiscardHandler), keys)})
}

func roundTrip(t *testing.T, conn net.Conn, line string) string {
	t.Helper()
	defer conn.Close()
	if _, err := io.WriteString(conn, line); err != nil {
		t.Fatal(err)
	}
	reply, _ := io.ReadAll(conn)
	return string(reply)
}

func TestDial_DirectNegotiatesProtocolAndCountsChannel(t *testing.T) {
	f := newFixture(t, "gw-1")
	listener := listen(t)
	serveGateway(t, listener, f.serverTLS(t), nil)
	keys := newFakeKeys()
	client := newTestClient(keys)

	attempt := &Attempt{}
	conn, err := client.Dial(WithAttempt(context.Background(), attempt),
		Target{GatewayID: "gw-1", DirectAddress: listener.Addr().String(), Gateway: *f.client}, Options{Protocol: ProtocolHealth})
	if err != nil {
		t.Fatal(err)
	}
	if got := len(client.deps.Load.openChannels["gw-1"]); got != 1 {
		t.Fatalf("open channels = %d, want 1", got)
	}
	if got := roundTrip(t, conn, "ping\n"); got != "infisical-health|ping\n" {
		t.Fatalf("reply = %q", got)
	}
	if _, open := client.deps.Load.openChannels["gw-1"]; open {
		t.Fatal("closing the tunnel must release its channel")
	}
	if attempt.Replayable() {
		t.Fatal("an established tunnel is not replayable")
	}
}

func TestDial_RefusesAnotherGateway(t *testing.T) {
	f := newFixture(t, "gw-other")
	listener := listen(t)
	serveGateway(t, listener, f.serverTLS(t), nil)
	keys := newFakeKeys()
	client := newTestClient(keys)

	attempt := &Attempt{}
	_, err := client.Dial(WithAttempt(context.Background(), attempt),
		Target{GatewayID: "gw-1", DirectAddress: listener.Addr().String(), Gateway: *f.client}, Options{Protocol: ProtocolHealth})
	httpErr, ok := err.(*errutil.Error)
	if !ok || httpErr.Status != 400 || httpErr.Message != "Failed to establish gateway mTLS: The connection reached a gateway other than 'gw-1'" {
		t.Fatalf("err = %v", err)
	}
	if !attempt.Replayable() {
		t.Fatal("a failed handshake leaves the attempt replayable")
	}
	if keys.values[suspectKey("gw-1")] != "1" {
		t.Fatal("a transport failure marks the gateway suspect")
	}
}

func TestDial_FallsBackToRelay(t *testing.T) {
	f := newFixture(t, "gw-1")
	relayListener := listen(t)
	serveGateway(t, relayListener, f.serverTLS(t), f.serverTLS(t))
	closed := listen(t)
	deadAddress := closed.Addr().String()
	_ = closed.Close()
	client := newTestClient(newFakeKeys())

	conn, err := client.Dial(context.Background(), Target{
		GatewayID: "gw-1", DirectAddress: deadAddress, RelayHost: relayListener.Addr().String(), Gateway: *f.client,
		Relay: &RelayCredentials{ClientCertificate: f.client.ClientCertificate, ClientPrivateKey: f.client.ClientPrivateKey, ServerCertificateChain: f.client.ServerCertificateChain},
	}, Options{Protocol: ProtocolHTTP})
	if err != nil {
		t.Fatal(err)
	}
	if got := roundTrip(t, conn, ""); got != "infisical-http-proxy|CONFIG\n" {
		t.Fatalf("reply = %q", got)
	}
}

func TestProbeRelay_ReportsNodeStyleRefusal(t *testing.T) {
	closed := listen(t)
	address := closed.Addr().String()
	_ = closed.Close()
	f := newFixture(t, "gw-1")
	err := newTestClient(newFakeKeys()).ProbeRelay(context.Background(), address, RelayCredentials{
		ClientCertificate: f.client.ClientCertificate, ClientPrivateKey: f.client.ClientPrivateKey, ServerCertificateChain: f.client.ServerCertificateChain,
	}, time.Second)
	if err == nil || err.Error() != "TLS connection error: connect ECONNREFUSED "+address {
		t.Fatalf("err = %v", err)
	}
}

func TestWithProxy_ForwardsAndSendsHTTPConfig(t *testing.T) {
	f := newFixture(t, "gw-1")
	listener := listen(t)
	serveGateway(t, listener, f.serverTLS(t), nil)
	client := newTestClient(newFakeKeys())

	var reply string
	err := client.WithProxy(context.Background(), Target{GatewayID: "gw-1", DirectAddress: listener.Addr().String(), Gateway: *f.client},
		Options{Protocol: ProtocolHTTP, HTTP: &HTTPConfig{CA: "ca", Verify: true}},
		func(ctx context.Context, port int) error {
			conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
			if err != nil {
				return err
			}
			reply = roundTrip(t, conn, "")
			return nil
		})
	if err != nil {
		t.Fatal(err)
	}
	if reply != "infisical-http-proxy|CONFIG ca=Y2E= verify=true\n" {
		t.Fatalf("reply = %q", reply)
	}
}

func TestWithProxy_TransportFailureIsReplayable(t *testing.T) {
	closed := listen(t)
	address := closed.Addr().String()
	_ = closed.Close()
	f := newFixture(t, "gw-1")
	client := newTestClient(newFakeKeys())

	attempt := &Attempt{}
	err := client.WithProxy(WithAttempt(context.Background(), attempt), Target{GatewayID: "gw-1", DirectAddress: address, Gateway: *f.client},
		Options{Protocol: ProtocolTCP},
		func(ctx context.Context, port int) error {
			conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
			if err != nil {
				return err
			}
			_, err = io.ReadAll(conn)
			if err == nil {
				err = io.ErrUnexpectedEOF
			}
			return err
		})
	if err == nil || !strings.HasPrefix(err.(*errutil.Error).Message, "Failed to establish gateway mTLS: connect ECONNREFUSED") {
		t.Fatalf("err = %v", err)
	}
	if !attempt.Replayable() {
		t.Fatal("nothing reached the target, so the attempt is replayable")
	}
}
