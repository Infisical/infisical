package tunnel

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/pki"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	relayConnectionTimeout = 100 * time.Second
	gatewayIdleTimeout     = 120 * time.Second
	directHandshakeTimeout = 3 * time.Second
	defaultRelayPort       = 8443
	proxyHost              = "127.0.0.1"
)

// Dialer opens the TCP connection under a tunnel.
type Dialer interface {
	DialContext(ctx context.Context, network, address string) (net.Conn, error)
}

type Deps struct {
	// Direct dials a gateway's direct address; it must refuse Infisical's own infrastructure.
	Direct Dialer
	// Relay dials a relay host under the instance's outbound rules.
	Relay Dialer
	Load  *LoadCache
	// DevelopmentMode skips the server hostname check, keeping the chain and identity checks.
	DevelopmentMode bool
	IsCloud         bool
}

// Client opens tunnels to gateways.
type Client struct {
	logger *slog.Logger
	deps   *Deps
}

func NewClient(logger *slog.Logger, deps *Deps) *Client {
	return &Client{logger: logger, deps: deps}
}

// RelayCredentials are the mTLS material a tunnel presents to a relay.
type RelayCredentials struct {
	ClientCertificate      string
	ClientPrivateKey       string
	ServerCertificateChain string
}

// Target is one gateway and the transports a tunnel may take to it.
type Target struct {
	GatewayID     string
	DirectAddress string
	RelayHost     string
	Gateway       pki.GatewayClientCredentials
	Relay         *RelayCredentials
}

// HTTPConfig is what an HTTP proxy tunnel tells the gateway about the target's TLS.
type HTTPConfig struct {
	// CA is a PEM bundle the gateway trusts for the target; empty uses its defaults.
	CA     string
	Verify bool
}

type Options struct {
	Protocol Protocol
	HTTP     *HTTPConfig
	// LongLived keeps an idle tunnel open rather than closing it after two minutes of silence.
	LongLived bool
}

// Dial opens one tunnel. Closing the returned connection closes the tunnel and its transport.
func (c *Client) Dial(ctx context.Context, target Target, opts Options) (net.Conn, error) {
	conn, err := c.open(ctx, target, opts)
	if err != nil {
		c.transportFailed(ctx, target.GatewayID)
		return nil, errutil.BadRequest("%s", err.Error()).WithErr(err)
	}
	return conn, nil
}

// WithProxy listens on a loopback port that forwards every connection through its own tunnel,
// and runs fn with that port, for clients that can only dial a host and port.
func (c *Client) WithProxy(ctx context.Context, target Target, opts Options, fn func(ctx context.Context, port int) error) error {
	var listenConfig net.ListenConfig
	listener, err := listenConfig.Listen(ctx, "tcp", net.JoinHostPort(proxyHost, "0"))
	if err != nil {
		c.transportFailed(ctx, target.GatewayID)
		return errutil.BadRequest("%s", err.Error()).WithErr(err)
	}
	proxyCtx, cancel := context.WithCancel(ctx)
	proxy := &proxy{client: c, target: target, opts: opts, listener: listener, cancel: cancel, conns: map[net.Conn]struct{}{}}
	proxy.wg.Add(1)
	go proxy.serve(proxyCtx)
	defer proxy.close()

	callbackErr := fn(ctx, listener.Addr().(*net.TCPAddr).Port)
	if callbackErr == nil {
		return nil
	}
	transportError := proxy.transportError()
	message := transportError
	if message == "" {
		message = errorMessage(callbackErr)
	}
	if transportError != "" && !proxy.establishedChannel() {
		c.transportFailed(ctx, target.GatewayID)
	}
	return errutil.BadRequest("%s", message).WithErr(callbackErr)
}

// ProbeRelay opens an mTLS connection to a relay and closes it.
func (c *Client) ProbeRelay(ctx context.Context, relayHost string, credentials RelayCredentials, timeout time.Duration) error {
	conn, err := c.dialRelay(ctx, relayHost, credentials, timeout)
	if err != nil {
		return err
	}
	return conn.Close()
}

func (c *Client) transportFailed(ctx context.Context, gatewayID string) {
	markTransportFailure(ctx)
	c.deps.Load.MarkSuspect(ctx, gatewayID)
}

func errorMessage(err error) string {
	var httpErr *errutil.Error
	if errors.As(err, &httpErr) {
		return httpErr.Message
	}
	return err.Error()
}

// open dials the direct address first when there is one, falling back to the relay; the
// handshake is part of the attempt so a direct address that accepts TCP but fails mTLS still
// falls back.
func (c *Client) open(ctx context.Context, target Target, opts Options) (net.Conn, error) {
	hasRelayFallback := target.DirectAddress != "" && target.RelayHost != "" && target.Relay != nil
	var conn net.Conn
	var err error
	if target.DirectAddress != "" {
		conn, err = c.openDirect(ctx, target, opts)
	} else {
		conn, err = c.openThroughRelay(ctx, target, opts)
	}
	if err != nil {
		c.logger.InfoContext(ctx, "gateway tunnel: transport failed", "gatewayId", target.GatewayID,
			"direct", target.DirectAddress != "", "error", err)
		if !hasRelayFallback {
			return nil, err
		}
		if conn, err = c.openThroughRelay(ctx, target, opts); err != nil {
			return nil, err
		}
	}
	// The gateway dials the target once it accepts the channel, so the attempt is no longer replayable.
	markTunnelEstablished(ctx)
	if opts.Protocol == ProtocolHTTP {
		if _, err := conn.Write([]byte(httpConfigCommand(opts.HTTP))); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("Failed to establish gateway mTLS: %s", nodeMessage(err))
		}
	}
	c.deps.Load.channelOpened(target.GatewayID)
	return &tunnelConn{Conn: conn, idle: !opts.LongLived, release: func() { c.deps.Load.channelClosed(target.GatewayID) }}, nil
}

func httpConfigCommand(cfg *HTTPConfig) string {
	if cfg == nil || cfg.CA == "" {
		return "CONFIG\n"
	}
	return fmt.Sprintf("CONFIG ca=%s verify=%t\n", base64.StdEncoding.EncodeToString([]byte(cfg.CA)), cfg.Verify)
}

func (c *Client) openDirect(ctx context.Context, target Target, opts Options) (net.Conn, error) {
	parsed, err := url.Parse("tcp://" + target.DirectAddress)
	if err != nil {
		return nil, err
	}
	host := parsed.Hostname()
	transport, err := c.deps.Direct.DialContext(ctx, "tcp", net.JoinHostPort(host, parsed.Port()))
	if err != nil {
		if message, refused := (egress.HostRefusal{Host: host, IsCloud: c.deps.IsCloud}).Message(err); refused {
			return nil, errors.New(message)
		}
		return nil, fmt.Errorf("Failed to establish gateway mTLS: %s", nodeMessage(err))
	}
	return c.handshakeGateway(ctx, transport, target, opts.Protocol, host, directHandshakeTimeout)
}

func (c *Client) openThroughRelay(ctx context.Context, target Target, opts Options) (net.Conn, error) {
	if target.RelayHost == "" || target.Relay == nil {
		return nil, errors.New("Gateway has no reachable transport")
	}
	transport, err := c.dialRelay(ctx, target.RelayHost, *target.Relay, relayConnectionTimeout)
	if err != nil {
		return nil, err
	}
	return c.handshakeGateway(ctx, transport, target, opts.Protocol, "localhost", gatewayIdleTimeout)
}

func (c *Client) dialRelay(ctx context.Context, relayHost string, credentials RelayCredentials, timeout time.Duration) (net.Conn, error) {
	host, portText, _ := strings.Cut(relayHost, ":")
	port, err := strconv.Atoi(portText)
	if err != nil || port == 0 {
		port = defaultRelayPort
	}
	certificate, err := tls.X509KeyPair([]byte(credentials.ClientCertificate), []byte(credentials.ClientPrivateKey))
	if err != nil {
		return nil, fmt.Errorf("Failed to create TLS connection: %w", err)
	}
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM([]byte(credentials.ServerCertificateChain))

	dialCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	raw, err := c.deps.Relay.DialContext(dialCtx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
			return nil, errors.New("TLS connection timeout")
		}
		if message, refused := (egress.HostRefusal{Host: host, IsCloud: c.deps.IsCloud}).Message(err); refused {
			return nil, errors.New(message)
		}
		return nil, fmt.Errorf("TLS connection error: %s", nodeMessage(err))
	}
	conn := tls.Client(raw, &tls.Config{
		ServerName:   host,
		Certificates: []tls.Certificate{certificate},
		RootCAs:      roots,
		MinVersion:   tls.VersionTLS12,
	})
	if err := conn.HandshakeContext(dialCtx); err != nil {
		_ = raw.Close()
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
			return nil, errors.New("TLS connection timeout")
		}
		return nil, fmt.Errorf("TLS connection error: %s", nodeMessage(err))
	}
	return conn, nil
}

// handshakeGateway runs the gateway mTLS inside transport. The gateway's certificate must chain to
// the org's server CA, name serverName (outside development) and, when it carries a gateway
// identity, name this gateway.
func (c *Client) handshakeGateway(ctx context.Context, transport net.Conn, target Target, protocol Protocol, serverName string, timeout time.Duration) (net.Conn, error) {
	certificate, err := tls.X509KeyPair([]byte(target.Gateway.ClientCertificate), []byte(target.Gateway.ClientPrivateKey))
	if err != nil {
		_ = transport.Close()
		return nil, fmt.Errorf("Failed to create gateway TLS connection: %w", err)
	}
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM([]byte(target.Gateway.ServerCertificateChain))
	conn := tls.Client(transport, &tls.Config{
		ServerName:   serverName,
		Certificates: []tls.Certificate{certificate},
		NextProtos:   protocol.alpn(),
		MinVersion:   tls.VersionTLS12,
		MaxVersion:   tls.VersionTLS13,
		// Verified below: development mode skips only the hostname check, which crypto/tls cannot do.
		InsecureSkipVerify: true, //nolint:gosec // the chain and identity are verified in VerifyConnection
		VerifyConnection: func(state tls.ConnectionState) error {
			return verifyGateway(state, roots, serverName, target.GatewayID, c.deps.DevelopmentMode)
		},
	})
	handshakeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := conn.HandshakeContext(handshakeCtx); err != nil {
		_ = transport.Close()
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
			return nil, errors.New("Gateway connection timeout")
		}
		return nil, fmt.Errorf("Failed to establish gateway mTLS: %s", nodeMessage(unwrapVerification(err)))
	}
	return conn, nil
}

type gatewayIdentityError struct{ gatewayID string }

func (e gatewayIdentityError) Error() string {
	return fmt.Sprintf("The connection reached a gateway other than '%s'", e.gatewayID)
}

func unwrapVerification(err error) error {
	var identity gatewayIdentityError
	if errors.As(err, &identity) {
		return identity
	}
	return err
}

func verifyGateway(state tls.ConnectionState, roots *x509.CertPool, serverName, gatewayID string, developmentMode bool) error {
	if len(state.PeerCertificates) == 0 {
		return errors.New("gateway presented no certificate")
	}
	leaf := state.PeerCertificates[0]
	intermediates := x509.NewCertPool()
	for _, certificate := range state.PeerCertificates[1:] {
		intermediates.AddCert(certificate)
	}
	verify := x509.VerifyOptions{Roots: roots, Intermediates: intermediates, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	if !developmentMode {
		verify.DNSName = serverName
	}
	if _, err := leaf.Verify(verify); err != nil {
		return err
	}
	identities := []string{}
	for _, uri := range leaf.URIs {
		if strings.HasPrefix(uri.String(), pki.GatewayIdentityURIPrefix) {
			identities = append(identities, uri.String())
		}
	}
	if len(identities) == 0 {
		return nil
	}
	for _, identity := range identities {
		if identity == pki.GatewayIdentityURIPrefix+gatewayID {
			return nil
		}
	}
	return gatewayIdentityError{gatewayID: gatewayID}
}

// tunnelConn closes after two minutes of silence unless the tunnel is long-lived, and releases
// its channel from the load cache once.
type tunnelConn struct {
	net.Conn
	idle    bool
	once    sync.Once
	release func()
}

func (t *tunnelConn) Read(p []byte) (int, error) {
	if t.idle {
		_ = t.Conn.SetDeadline(time.Now().Add(gatewayIdleTimeout))
	}
	return t.Conn.Read(p)
}

func (t *tunnelConn) Write(p []byte) (int, error) {
	if t.idle {
		_ = t.Conn.SetDeadline(time.Now().Add(gatewayIdleTimeout))
	}
	return t.Conn.Write(p)
}

func (t *tunnelConn) Close() error {
	t.once.Do(t.release)
	return t.Conn.Close()
}
