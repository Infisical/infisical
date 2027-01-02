package proxyagenttest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxyagent/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract is the behaviour every store.Store must have. newProxy stores a proxy with no CA at token
// version 1 and poll interval 45, returning its id and org.
func RunStoreContract(t *testing.T, s store.Store, newProxy func(t *testing.T) (uuid.UUID, string)) {
	t.Helper()
	ctx := t.Context()

	t.Run("find returns the proxy with its org, and nil when absent", func(t *testing.T) {
		id, orgID := newProxy(t)
		p, err := s.Find(ctx, id, pgtx.Primary)
		if err != nil || p == nil || p.OrgID() != orgID || p.TokenVersion() != 1 {
			t.Fatalf("%v %+v", err, p)
		}
		if p, err := s.Find(ctx, uuid.New(), pgtx.Primary); p != nil || err != nil {
			t.Fatalf("absent: %v %v", p, err)
		}
	})

	t.Run("a heartbeat copies the poll interval, only at the token version", func(t *testing.T) {
		id, _ := newProxy(t)
		if p, err := s.RecordHeartbeat(ctx, id, 2, time.Now()); p != nil || err != nil {
			t.Fatalf("stale version: %v %v", p, err)
		}
		p, err := s.RecordHeartbeat(ctx, id, 1, time.Now())
		if err != nil || p == nil || p.Heartbeat() == nil || p.Record().HeartbeatTTL == nil || *p.Record().HeartbeatTTL != 45 {
			t.Fatalf("%v %+v", err, p)
		}
	})

	t.Run("a CA is only stored where there is none, at the token version", func(t *testing.T) {
		id, _ := newProxy(t)
		ca := store.StoredRootCa{Certificate: "cert-a", EncryptedPrivateKey: []byte("key"), Fingerprint: "SHA256:AA", ExpiresAt: time.Now().Add(time.Hour).UTC().Truncate(time.Millisecond)}
		if ok, err := s.StoreRootCaIfMissing(ctx, id, 2, ca); ok || err != nil {
			t.Fatalf("stale version: %v %v", ok, err)
		}
		if ok, err := s.StoreRootCaIfMissing(ctx, id, 1, ca); !ok || err != nil {
			t.Fatalf("fill: %v %v", ok, err)
		}
		ca.Certificate = "cert-b"
		if ok, err := s.StoreRootCaIfMissing(ctx, id, 1, ca); ok || err != nil {
			t.Fatalf("second fill: %v %v", ok, err)
		}
		p, _ := s.Find(ctx, id, pgtx.Primary)
		if *p.RootCaCertificate() != "cert-a" || string(p.Record().EncryptedRootCaPrivateKey) != "key" {
			t.Fatalf("%+v", p.Record())
		}
	})

	t.Run("a fingerprint is recorded only at the token version", func(t *testing.T) {
		id, _ := newProxy(t)
		at := time.Now().Add(time.Hour).UTC().Truncate(time.Millisecond)
		if ok, err := s.RecordRootCaFingerprint(ctx, id, 2, "SHA256:BB", at); ok || err != nil {
			t.Fatalf("stale version: %v %v", ok, err)
		}
		if ok, err := s.RecordRootCaFingerprint(ctx, id, 1, "SHA256:BB", at); !ok || err != nil {
			t.Fatalf("%v %v", ok, err)
		}
		p, _ := s.Find(ctx, id, pgtx.Primary)
		if *p.RootCaFingerprint() != "SHA256:BB" || !p.RootCaExpiresAt().Equal(at) {
			t.Fatalf("%+v", p.Record())
		}
	})
}
