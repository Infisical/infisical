package service

import (
	"context"
	"testing"

	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/errutil"
)

// storedProxies answers FindKubernetesProxyOf from a map of gateway id to its reviewer.
type storedProxies map[string]*resourceauth.KubernetesProxy

func (p storedProxies) FindKubernetesProxyOf(_ context.Context, resource resourceauthmodels.ResourceRef) (*resourceauth.KubernetesProxy, error) {
	return p[resource.ID], nil
}

// noConnection is a gateway with no usable transport.
type noConnection struct{ asked []PlatformTarget }

func (c *noConnection) PlatformConnectionDetails(_ context.Context, target PlatformTarget) (*ConnectionDetails, error) {
	c.asked = append(c.asked, target)
	return nil, nil
}

func newReviewService(h *routingHarness, proxies storedProxies, connections PlatformConnections) *KubernetesReviewService {
	return NewKubernetesReviewService(context.Background(), testLogger(), &KubernetesReviewDeps{
		Gateways: h.fake.Gateways(), Pools: h.fake.Pools(), Routing: h.routing, Connections: connections, Proxies: proxies,
	})
}

func TestKubernetesReview_AssertNoProxyCycle(t *testing.T) {
	h := newRoutingHarness(t)
	self := h.member(t, "self", true)
	other := h.seedGateway(t, h.orgID, "other")
	third := h.seedGateway(t, h.orgID, "third")
	proxies := storedProxies{
		other.ID(): {GatewayV2ID: third.ID()},
		third.ID(): {GatewayV2ID: self.ID()},
	}
	review := newReviewService(h, proxies, &noConnection{})

	cases := []struct {
		name    string
		proxy   KubernetesProxyChoice
		message string
	}{
		{"itself", KubernetesProxyChoice{GatewayV2ID: self.ID()}, "A gateway cannot review its own Kubernetes token. Select a different gateway, one that is already enrolled and connected."},
		{"a pool it belongs to", KubernetesProxyChoice{GatewayPoolID: h.pool.ID()}, "This gateway is a member of the selected pool, so the pool could be asked to review its own token. Choose a pool it does not belong to."},
		{"a chain back to it", KubernetesProxyChoice{GatewayV2ID: other.ID()}, "The selected reviewer eventually reviews through this gateway, so neither could ever authenticate. Point one of them at a gateway outside the chain."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := review.AssertNoProxyCycle(t.Context(), self.ID(), tc.proxy)
			assertRefused(t, err, 400, "BadRequest", tc.message)
		})
	}

	if err := review.AssertNoProxyCycle(t.Context(), other.ID(), KubernetesProxyChoice{}); err != nil {
		t.Fatalf("no reviewer is not a cycle: %v", err)
	}
}

func TestKubernetesReview_ChainWalkStopsAtTheDepthLimit(t *testing.T) {
	h := newRoutingHarness(t)
	self := h.seedGateway(t, h.orgID, "self")
	proxies := storedProxies{}
	chain := make([]string, maxProxyChainDepth+1)
	for i := range chain {
		chain[i] = h.seedGateway(t, h.orgID, "hop-"+string(rune('a'+i))).ID()
	}
	for i := 0; i < len(chain)-1; i++ {
		proxies[chain[i]] = &resourceauth.KubernetesProxy{GatewayV2ID: chain[i+1]}
	}
	proxies[chain[len(chain)-1]] = &resourceauth.KubernetesProxy{GatewayV2ID: self.ID()}

	if err := newReviewService(h, proxies, &noConnection{}).AssertNoProxyCycle(t.Context(), self.ID(), KubernetesProxyChoice{GatewayV2ID: chain[0]}); err != nil {
		t.Fatalf("a cycle past the depth limit must not be reported: %v", err)
	}
}

func TestKubernetesReview_ProxyResolverRefusals(t *testing.T) {
	h := newRoutingHarness(t)
	gateway := h.seedGateway(t, h.orgID, "reviewer")
	otherOrg := h.fake.AddOrg("other", "")
	foreign := h.seedGateway(t, otherOrg, "foreign")
	connections := &noConnection{}
	resolve := newReviewService(h, storedProxies{}, connections).ProxyResolver()

	_, err := resolve(t.Context(), resourceauth.KubernetesProxyRequest{OrgID: h.orgID, GatewayV2ID: foreign.ID(), KubernetesHost: "https://k8s.example.com:6443"})
	assertRefused(t, err, 404, "NotFound", "Gateway with ID '"+foreign.ID()+"' not found")
	_, err = resolve(t.Context(), resourceauth.KubernetesProxyRequest{OrgID: otherOrg, GatewayPoolID: h.pool.ID()})
	assertRefused(t, err, 404, "NotFound", "Gateway pool with ID '"+h.pool.ID()+"' not found")
	if len(connections.asked) != 0 {
		t.Fatal("credentials were requested for a gateway outside the org")
	}

	_, err = resolve(t.Context(), resourceauth.KubernetesProxyRequest{OrgID: h.orgID, GatewayV2ID: gateway.ID(), KubernetesHost: "https://k8s.example.com:6443"})
	assertRefused(t, err, 400, "BadRequest", unreachableKubernetesReview)
	if len(connections.asked) != 1 || connections.asked[0].TargetHost != "k8s.example.com" || connections.asked[0].TargetPort != 6443 {
		t.Fatalf("asked for %+v", connections.asked)
	}

	_, err = resolve(t.Context(), resourceauth.KubernetesProxyRequest{OrgID: h.orgID, GatewayV2ID: gateway.ID()})
	assertRefused(t, err, 400, "BadRequest", unreachableKubernetesReview)
	if last := connections.asked[len(connections.asked)-1]; last.TargetHost != inClusterAPIServer || last.TargetPort != 443 {
		t.Fatalf("gateway review asked for %+v", last)
	}

	_, err = resolve(t.Context(), resourceauth.KubernetesProxyRequest{OrgID: h.orgID, GatewayPoolID: h.pool.ID()})
	if _, ok := err.(*errutil.Error); !ok {
		t.Fatalf("an empty pool must refuse: %v", err)
	}
}
