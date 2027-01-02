package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/domain/agentvault/proxyagent/service"
	proxyagenttest "github.com/infisical/api/internal/domain/agentvault/proxyagent/testing"
	"github.com/infisical/api/internal/platform/errutil"
)

type keys struct{}

func (keys) SealRootCaKey(_ context.Context, _ string, key []byte) ([]byte, error) {
	return append([]byte("sealed:"), key...), nil
}

func (keys) OpenRootCaKey(_ context.Context, _ string, sealed []byte) ([]byte, error) {
	return []byte(strings.TrimPrefix(string(sealed), "sealed:")), nil
}

func newService(t *testing.T) (*service.Service, *proxyagenttest.FakeStore) {
	t.Helper()
	f := proxyagenttest.NewFakeStore()
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Proxies: f, Keys: keys{}, SiteURL: "https://app.infisical.com",
	})
	return svc, f
}

func put(f *proxyagenttest.FakeStore, typ proxymodels.Type) proxymodels.Record {
	url := "https://mcp.example.com"
	rec := proxymodels.Record{ID: uuid.New(), ProjectID: uuid.NewString(), Type: typ, Name: "edge", TokenVersion: 2,
		PollInterval: 60, TrafficPolicy: proxymodels.TrafficPolicyServiceHosts, PublicURL: &url}
	f.Put(rec)
	return rec
}

func assertErr(t *testing.T, err error, status int, name, contains string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != status || (name != "" && apiErr.Name != name) || !strings.Contains(apiErr.Message, contains) {
		t.Fatalf("want %d %s %q, got %v", status, name, contains, err)
	}
}

func TestBootstrap(t *testing.T) {
	t.Run("an MCP gateway gets its sign-in server and no CA", func(t *testing.T) {
		svc, f := newService(t)
		rec := put(f, proxymodels.TypeMcpGateway)
		got, err := svc.Bootstrap(t.Context(), service.Caller{ProxyID: rec.ID, TokenVersion: 2}, service.BootstrapInput{})
		if err != nil || got.RootCa != nil || got.Config.Mcp == nil || got.Config.Mcp.AuthorizationServer != "https://app.infisical.com/api/v1/agent-vault/mcp/oauth" {
			t.Fatalf("%v %+v", err, got)
		}
		if got.Config.TrafficPolicy != proxymodels.TrafficPolicyBundleHosts {
			t.Fatalf("policy %s", got.Config.TrafficPolicy)
		}
	})

	t.Run("a token passed to the wrong command is refused before anything is written", func(t *testing.T) {
		svc, f := newService(t)
		rec := put(f, proxymodels.TypeProxy)
		mcp := proxymodels.TypeMcpGateway
		_, err := svc.Bootstrap(t.Context(), service.Caller{ProxyID: rec.ID, TokenVersion: 2}, service.BootstrapInput{Type: &mcp})
		assertErr(t, err, 403, "AgentVaultProxyTypeMismatch", "This token belongs to a proxy.")
		if got, _ := f.Get(rec.ID); got.RootCaCertificate != nil {
			t.Fatal("a CA was written")
		}
		gateway := put(f, proxymodels.TypeMcpGateway)
		served := "pem"
		_, err = svc.Bootstrap(t.Context(), service.Caller{ProxyID: gateway.ID, TokenVersion: 2}, service.BootstrapInput{ServedCaCertificate: &served})
		assertErr(t, err, 403, "AgentVaultProxyTypeMismatch", "This token belongs to an MCP gateway.")
	})

	t.Run("a rotated token and a deleted proxy are refused", func(t *testing.T) {
		svc, f := newService(t)
		rec := put(f, proxymodels.TypeProxy)
		_, err := svc.Bootstrap(t.Context(), service.Caller{ProxyID: rec.ID, TokenVersion: 1}, service.BootstrapInput{})
		assertErr(t, err, 401, "ProxyTokenRejected", "This Agent Vault token has been revoked")
		_, err = svc.Bootstrap(t.Context(), service.Caller{ProxyID: uuid.New(), TokenVersion: 1}, service.BootstrapInput{})
		assertErr(t, err, 401, "", "This proxy no longer exists")
	})

	t.Run("a proxy enrolled without a CA gets one, and the same one on its next start", func(t *testing.T) {
		svc, f := newService(t)
		rec := put(f, proxymodels.TypeProxy)
		first, err := svc.Bootstrap(t.Context(), service.Caller{ProxyID: rec.ID, TokenVersion: 2}, service.BootstrapInput{})
		if err != nil || first.RootCa == nil || !strings.Contains(first.RootCa.PrivateKey, "PRIVATE KEY") {
			t.Fatalf("%v %+v", err, first)
		}
		stored, _ := f.Get(rec.ID)
		if stored.RootCaFingerprint == nil || stored.RootCaCertificate == nil {
			t.Fatalf("%+v", stored)
		}
		second, err := svc.Bootstrap(t.Context(), service.Caller{ProxyID: rec.ID, TokenVersion: 2}, service.BootstrapInput{})
		if err != nil || second.RootCa.Certificate != first.RootCa.Certificate || second.RootCa.PrivateKey != first.RootCa.PrivateKey {
			t.Fatalf("%v", err)
		}
	})

	t.Run("a proxy serving its own CA records its fingerprint and gets none back", func(t *testing.T) {
		svc, f := newService(t)
		rec := put(f, proxymodels.TypeProxy)
		generated, err := proxymodels.GenerateRootCa(time.Now())
		if err != nil {
			t.Fatal(err)
		}
		got, err := svc.Bootstrap(t.Context(), service.Caller{ProxyID: rec.ID, TokenVersion: 2}, service.BootstrapInput{ServedCaCertificate: &generated.Certificate})
		if err != nil || got.RootCa != nil {
			t.Fatalf("%v %+v", err, got)
		}
		stored, _ := f.Get(rec.ID)
		if stored.RootCaFingerprint == nil || *stored.RootCaFingerprint != generated.Fingerprint || stored.RootCaCertificate != nil {
			t.Fatalf("%+v", stored)
		}
	})

	t.Run("a served certificate that isn't a CA is refused and nothing is recorded", func(t *testing.T) {
		svc, f := newService(t)
		rec := put(f, proxymodels.TypeProxy)
		garbage := "not a certificate"
		_, err := svc.Bootstrap(t.Context(), service.Caller{ProxyID: rec.ID, TokenVersion: 2}, service.BootstrapInput{ServedCaCertificate: &garbage})
		assertErr(t, err, 400, "", "is not a valid PEM certificate")
		if stored, _ := f.Get(rec.ID); stored.RootCaFingerprint != nil {
			t.Fatal("recorded")
		}
	})
}

func TestHeartbeat(t *testing.T) {
	svc, f := newService(t)
	rec := put(f, proxymodels.TypeProxy)
	cfg, err := svc.Heartbeat(t.Context(), service.Caller{ProxyID: rec.ID, TokenVersion: 2})
	if err != nil || cfg.PollInterval != 60 || cfg.Mcp != nil {
		t.Fatalf("%v %+v", err, cfg)
	}
	if stored, _ := f.Get(rec.ID); stored.Heartbeat == nil || *stored.HeartbeatTTL != 60 {
		t.Fatalf("%+v", stored)
	}
	_, err = svc.Heartbeat(t.Context(), service.Caller{ProxyID: rec.ID, TokenVersion: 1})
	assertErr(t, err, 401, "ProxyTokenRejected", "This Agent Vault token has been revoked")
}
