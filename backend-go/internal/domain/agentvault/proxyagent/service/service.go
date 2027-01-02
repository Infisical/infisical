// Package service holds what a running proxy or MCP gateway does with its own token: start (bootstrap) and report
// in (heartbeat). Spec: backend/src/ee/services/agent-vault-proxy/agent-vault-proxy-service.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/domain/agentvault/proxyagent/models"
	"github.com/infisical/api/internal/domain/agentvault/proxyagent/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Keys seals and opens a proxy's CA private key with its project's data key.
type Keys interface {
	SealRootCaKey(ctx context.Context, projectID string, privateKeyPEM []byte) ([]byte, error)
	OpenRootCaKey(ctx context.Context, projectID string, sealed []byte) ([]byte, error)
}

type Deps struct {
	Proxies store.Store
	Keys    Keys
	SiteURL string
	Now     func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

// Caller is the proxy a token names and the token version the auth check accepted.
type Caller struct {
	ProxyID      uuid.UUID
	TokenVersion int
}

// RootCa is a CA with its private key, handed to a proxy that doesn't serve its own.
type RootCa struct {
	Certificate string
	PrivateKey  string
}

type Bootstrapped struct {
	Proxy  *proxymodels.Proxy
	Config models.Config
	// RootCa is nil for an MCP gateway and for a proxy serving its own CA.
	RootCa *RootCa
}

type BootstrapInput struct {
	ServedCaCertificate *string
	Type                *proxymodels.Type
}

// Bootstrap runs on every start. A proxy serving its own CA reports it and gets none back; either way the row ends
// up showing the CA the most recent start serves. An MCP gateway never has a CA.
func (s *Service) Bootstrap(ctx context.Context, caller Caller, in BootstrapInput) (*Bootstrapped, error) {
	proxy, err := s.deps.Proxies.Find(ctx, caller.ProxyID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if proxy == nil {
		return nil, errutil.Unauthorized("This proxy no longer exists")
	}
	// The auth check ran on an earlier read; a rotation landing in between must not hand the old token the new CA.
	if proxy.TokenVersion() != caller.TokenVersion {
		return nil, models.ErrTokenRejected()
	}
	if err := models.AssertStartedByItsCommand(proxy, in.Type, in.ServedCaCertificate != nil); err != nil {
		return nil, err
	}
	result := &Bootstrapped{Proxy: proxy, Config: models.ConfigOf(proxy, s.deps.SiteURL)}
	if proxy.Record().Type == proxymodels.TypeMcpGateway {
		return result, nil
	}

	var fingerprint string
	var expiresAt time.Time
	recorded := false
	if in.ServedCaCertificate != nil {
		served, err := models.ParseServedRootCa(*in.ServedCaCertificate, s.deps.Now())
		if err != nil {
			return nil, err
		}
		fingerprint, expiresAt = served.Fingerprint, served.ExpiresAt
	} else {
		rootCa, filled, err := s.getOrCreateRootCa(ctx, proxy)
		if err != nil {
			return nil, err
		}
		held, err := proxymodels.ReadRootCa(rootCa.Certificate)
		if err != nil {
			return nil, errutil.InternalServer("Failed to load this proxy's certificate authority").WithErrf("proxyagent.Bootstrap: %w", err)
		}
		result.RootCa, recorded = rootCa, filled
		fingerprint, expiresAt = held.Fingerprint, held.ExpiresAt
	}

	current := proxy.RootCaFingerprint()
	if !recorded && (current == nil || *current != fingerprint) {
		// Tied to the checked version, so a start whose token was rotated in between can't overwrite the rotation.
		ok, err := s.deps.Proxies.RecordRootCaFingerprint(ctx, proxy.ID(), caller.TokenVersion, fingerprint, expiresAt)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, models.ErrTokenRejected()
		}
	}
	return result, nil
}

func (s *Service) openRootCa(ctx context.Context, proxy *proxymodels.Proxy) (*RootCa, error) {
	rec := proxy.Record()
	if rec.RootCaCertificate == nil || len(rec.EncryptedRootCaPrivateKey) == 0 {
		return nil, nil //nolint:nilnil // no CA yet
	}
	key, err := s.deps.Keys.OpenRootCaKey(ctx, rec.ProjectID, rec.EncryptedRootCaPrivateKey)
	if err != nil {
		return nil, err
	}
	return &RootCa{Certificate: *rec.RootCaCertificate, PrivateKey: string(key)}, nil
}

// getOrCreateRootCa gives a proxy enrolled before every proxy got a CA its first one. Several of its starts can
// race: the store lets one win and the rest read its CA back. filled: this call already recorded the fingerprint.
func (s *Service) getOrCreateRootCa(ctx context.Context, proxy *proxymodels.Proxy) (*RootCa, bool, error) {
	existing, err := s.openRootCa(ctx, proxy)
	if err != nil || existing != nil {
		return existing, false, err
	}
	generated, err := proxymodels.GenerateRootCa(s.deps.Now())
	if err != nil {
		return nil, false, errutil.InternalServer("Failed to create the proxy's certificate authority").WithErrf("proxyagent.getOrCreateRootCa: %w", err)
	}
	sealed, err := s.deps.Keys.SealRootCaKey(ctx, proxy.ProjectID(), []byte(generated.PrivateKeyPEM))
	if err != nil {
		return nil, false, err
	}
	filled, err := s.deps.Proxies.StoreRootCaIfMissing(ctx, proxy.ID(), proxy.TokenVersion(), store.StoredRootCa{
		Certificate: generated.Certificate, EncryptedPrivateKey: sealed, Fingerprint: generated.Fingerprint, ExpiresAt: generated.ExpiresAt,
	})
	if err != nil {
		return nil, false, err
	}
	if filled {
		return &RootCa{Certificate: generated.Certificate, PrivateKey: generated.PrivateKeyPEM}, true, nil
	}
	// Primary: the replica may not have the winner's CA yet.
	winner, err := s.deps.Proxies.Find(ctx, proxy.ID(), pgtx.Primary)
	if err != nil {
		return nil, false, err
	}
	if winner == nil {
		return nil, false, errutil.Unauthorized("This proxy no longer exists")
	}
	if winner.TokenVersion() != proxy.TokenVersion() {
		return nil, false, models.ErrTokenRejected()
	}
	opened, err := s.openRootCa(ctx, winner)
	if err != nil {
		return nil, false, err
	}
	if opened == nil {
		return nil, false, errutil.InternalServer("Failed to load this proxy's certificate authority")
	}
	return opened, false, nil
}

// Heartbeat records the check-in and returns the settings to run with. The auth check ran on an earlier read, so a
// revoke or rotation landing in between leaves no row to update.
func (s *Service) Heartbeat(ctx context.Context, caller Caller) (models.Config, error) {
	proxy, err := s.deps.Proxies.RecordHeartbeat(ctx, caller.ProxyID, caller.TokenVersion, s.deps.Now())
	if err != nil {
		return models.Config{}, err
	}
	if proxy == nil {
		return models.Config{}, models.ErrTokenRejected()
	}
	return models.ConfigOf(proxy, s.deps.SiteURL), nil
}
