package service

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	// The cycle walk stops here, so a cycle already in the data cannot spin it.
	maxProxyChainDepth           = 10
	kubernetesProxyTimeout       = 10 * time.Second
	kubernetesProxyMaxBodyBytes  = 64 * 1024
	unreachableKubernetesReview  = "The gateway selected to review Kubernetes tokens is not reachable. It must be enrolled and connected before another gateway can authenticate through it."
	gatewayReviewTarget          = "the Kubernetes API server via the selected gateway"
	gatewayK8sServiceAccountHint = "use-k8s-sa"
	// Routing metadata only: in gateway review mode the gateway resolves its own API server.
	inClusterAPIServer = "https://kubernetes.default.svc.cluster.local"
)

// KubernetesProxies reads the Kubernetes proxy a resource's auth method reviews through.
type KubernetesProxies interface {
	FindKubernetesProxyOf(ctx context.Context, resource resourceauthmodels.ResourceRef) (*resourceauth.KubernetesProxy, error)
}

// PoolSelector picks a healthy member of a pool.
type PoolSelector interface {
	SelectGatewayFromPool(ctx context.Context, in SelectFromPool) (*models.Gateway, error)
}

// ProxyTunnels opens a loopback port tunneled to a target through a gateway.
type ProxyTunnels interface {
	WithProxy(ctx context.Context, target tunnel.Target, opts tunnel.Options, fn func(ctx context.Context, port int) error) error
}

type KubernetesReviewDeps struct {
	Gateways    store.Gateways
	Pools       store.Pools
	Routing     PoolSelector
	Connections PlatformConnections
	Tunnels     ProxyTunnels
	Proxies     KubernetesProxies
}

// KubernetesReviewService routes Kubernetes TokenReviews through a gateway, for clusters whose API
// server Infisical cannot reach: with no host the gateway reviews with its own service account over
// an HTTP proxy, otherwise Infisical reviews over a TCP tunnel to the host.
type KubernetesReviewService struct {
	logger *slog.Logger
	deps   *KubernetesReviewDeps
}

func NewKubernetesReviewService(_ context.Context, logger *slog.Logger, deps *KubernetesReviewDeps) *KubernetesReviewService {
	return &KubernetesReviewService{logger: logger, deps: deps}
}

// ProxyResolver checks the gateway or pool belongs to the org (connection details look gateways
// up by id alone) and builds the tunneled executor.
func (s *KubernetesReviewService) ProxyResolver() resourceauth.KubernetesProxyResolver {
	return func(ctx context.Context, req resourceauth.KubernetesProxyRequest) (kubernetes.Target, error) {
		if req.GatewayV2ID != "" {
			gateway, err := s.deps.Gateways.FindByID(ctx, req.GatewayV2ID, pgtx.Replica)
			if err != nil {
				return kubernetes.Target{}, err
			}
			if gateway == nil || gateway.OrgID() != req.OrgID {
				return kubernetes.Target{}, errutil.NotFound("Gateway with ID '%s' not found", req.GatewayV2ID)
			}
		}
		if req.GatewayPoolID != "" {
			pool, err := s.deps.Pools.FindByID(ctx, req.GatewayPoolID)
			if err != nil {
				return kubernetes.Target{}, err
			}
			if pool == nil || pool.OrgID() != req.OrgID {
				return kubernetes.Target{}, errutil.NotFound("Gateway pool with ID '%s' not found", req.GatewayPoolID)
			}
		}

		// The target is baked into the client certificate, so the executor must dial the same one.
		targetHost, targetPort, err := kubernetesTarget(req.KubernetesHost)
		if err != nil {
			return kubernetes.Target{}, errutil.BadRequest("Invalid Kubernetes host").WithErr(err)
		}
		gatewayID := req.GatewayV2ID
		if req.GatewayPoolID != "" {
			selected, err := s.deps.Routing.SelectGatewayFromPool(ctx, SelectFromPool{PoolID: req.GatewayPoolID})
			if err != nil {
				return kubernetes.Target{}, err
			}
			gatewayID = selected.ID()
		}
		if gatewayID == "" {
			return kubernetes.Target{}, errutil.BadRequest(unreachableKubernetesReview)
		}
		details, err := s.deps.Connections.PlatformConnectionDetails(ctx, PlatformTarget{GatewayID: gatewayID, TargetHost: targetHost, TargetPort: targetPort})
		if err != nil {
			return kubernetes.Target{}, err
		}
		if details == nil {
			return kubernetes.Target{}, errutil.BadRequest(unreachableKubernetesReview)
		}
		name := req.KubernetesHost
		if name == "" {
			name = gatewayReviewTarget
		}
		return kubernetes.Target{Executor: s.executor(details.Target(), req, targetHost), Name: name}, nil
	}
}

func kubernetesTarget(kubernetesHost string) (string, int, error) {
	if kubernetesHost == "" {
		return inClusterAPIServer, 443, nil
	}
	raw := kubernetesHost
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", 0, err
	}
	port := 443
	if p := parsed.Port(); p != "" {
		if port, err = strconv.Atoi(p); err != nil {
			return "", 0, err
		}
	}
	return parsed.Hostname(), port, nil
}

func (s *KubernetesReviewService) executor(target tunnel.Target, req resourceauth.KubernetesProxyRequest, serverName string) kubernetes.Executor {
	gatewayReview := req.KubernetesHost == ""
	opts := tunnel.Options{Protocol: tunnel.ProtocolTCP}
	if gatewayReview {
		opts.Protocol = tunnel.ProtocolHTTP
	}
	return func(ctx context.Context, method, path string, body any, headers map[string]string) (*kubernetes.Response, error) {
		ctx, cancel := context.WithTimeout(ctx, kubernetesProxyTimeout)
		defer cancel()
		var res *kubernetes.Response
		err := s.deps.Tunnels.WithProxy(ctx, target, opts, func(ctx context.Context, port int) error {
			var err error
			res, err = proxiedKubernetesRequest(ctx, port, gatewayReview, req, serverName, method, path, body, headers)
			return err
		})
		if err != nil {
			var requestErr *kubernetes.RequestError
			if errors.As(err, &requestErr) {
				return nil, requestErr
			}
			return nil, kubernetes.TransportFailure(err)
		}
		return res, nil
	}
}

func proxiedKubernetesRequest(ctx context.Context, port int, gatewayReview bool, req resourceauth.KubernetesProxyRequest, serverName, method, path string, body any, headers map[string]string) (*kubernetes.Response, error) {
	scheme := "https"
	if gatewayReview {
		scheme = "http"
	}
	var payload io.Reader = http.NoBody
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, fmt.Errorf("encode request body: %w", err)
		}
		payload = bytes.NewReader(encoded)
	}
	httpReq, err := http.NewRequestWithContext(ctx, strings.ToUpper(method), fmt.Sprintf("%s://localhost:%d%s", scheme, port, path), payload)
	if err != nil {
		return nil, fmt.Errorf("build request: %w", err)
	}
	for name, value := range headers {
		httpReq.Header.Set(name, value)
	}
	if body != nil && httpReq.Header.Get("Content-Type") == "" {
		httpReq.Header.Set("Content-Type", "application/json")
	}
	transport := &http.Transport{
		DisableKeepAlives: true,
		Proxy:             nil,
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
		},
	}
	if gatewayReview {
		// The gateway presents its own credentials at the far end, so there is no TLS session here.
		httpReq.Header.Set("x-infisical-action", gatewayK8sServiceAccountHint)
	} else {
		tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: serverName, InsecureSkipVerify: !req.VerifyTLSCertificate} //nolint:gosec // the operator may turn verification off for a cluster with a private CA
		if req.CaCertificate != "" {
			pool := x509.NewCertPool()
			pool.AppendCertsFromPEM([]byte(req.CaCertificate))
			tlsConfig.RootCAs = pool
		}
		transport.TLSClientConfig = tlsConfig
	}
	defer transport.CloseIdleConnections()
	res, err := (&http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Do(httpReq)
	if err != nil {
		return nil, kubernetes.TransportFailure(err)
	}
	defer func() { _ = res.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(res.Body, kubernetesProxyMaxBodyBytes+1))
	if err != nil {
		return nil, kubernetes.TransportFailure(err)
	}
	if len(raw) > kubernetesProxyMaxBodyBytes {
		return nil, &kubernetes.RequestError{Failure: kubernetes.FailureOther, Err: fmt.Errorf("maxContentLength size of %d exceeded", kubernetesProxyMaxBodyBytes)}
	}
	return &kubernetes.Response{Status: res.StatusCode, Body: raw}, nil
}

// KubernetesProxyChoice is the gateway or pool a Kubernetes review would route through.
type KubernetesProxyChoice struct {
	GatewayV2ID   string
	GatewayPoolID string
}

// AssertNoProxyCycle refuses a reviewer that is, or eventually reviews through, the gateway itself:
// its tunnel only exists once it has authenticated, so neither could ever log in.
func (s *KubernetesReviewService) AssertNoProxyCycle(ctx context.Context, gatewayID string, proxy KubernetesProxyChoice) error {
	if proxy.GatewayV2ID == gatewayID {
		return errutil.BadRequest("A gateway cannot review its own Kubernetes token. Select a different gateway, one that is already enrolled and connected.")
	}
	if proxy.GatewayPoolID != "" {
		members, err := s.deps.Pools.ListMembers(ctx, proxy.GatewayPoolID)
		if err != nil {
			return err
		}
		for _, member := range members {
			if member.ID == gatewayID {
				return errutil.BadRequest("This gateway is a member of the selected pool, so the pool could be asked to review its own token. Choose a pool it does not belong to.")
			}
		}
	}
	return s.assertChainAvoids(ctx, gatewayID, proxy, 0, map[string]bool{})
}

func (s *KubernetesReviewService) assertChainAvoids(ctx context.Context, gatewayID string, proxy KubernetesProxyChoice, depth int, seen map[string]bool) error {
	if depth >= maxProxyChainDepth {
		return nil
	}
	var candidates []string
	switch {
	case proxy.GatewayV2ID != "":
		candidates = []string{proxy.GatewayV2ID}
	case proxy.GatewayPoolID != "":
		members, err := s.deps.Pools.ListMembers(ctx, proxy.GatewayPoolID)
		if err != nil {
			return err
		}
		for _, member := range members {
			candidates = append(candidates, member.ID)
		}
	}
	for _, candidate := range candidates {
		if candidate == gatewayID {
			return errutil.BadRequest("The selected reviewer eventually reviews through this gateway, so neither could ever authenticate. Point one of them at a gateway outside the chain.")
		}
	}
	for _, candidate := range candidates {
		if seen[candidate] {
			continue
		}
		seen[candidate] = true
		stored, err := s.deps.Proxies.FindKubernetesProxyOf(ctx, resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: candidate})
		if err != nil {
			return err
		}
		next := KubernetesProxyChoice{}
		if stored != nil {
			next = KubernetesProxyChoice{GatewayV2ID: stored.GatewayV2ID, GatewayPoolID: stored.GatewayPoolID}
		}
		if err := s.assertChainAvoids(ctx, gatewayID, next, depth+1, seen); err != nil {
			return err
		}
	}
	return nil
}
