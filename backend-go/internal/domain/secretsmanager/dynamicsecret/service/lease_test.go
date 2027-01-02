package service

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func (h *harness) revoke(leaseID uuid.UUID, forced bool) (*LeaseResult, error) {
	return h.svc.RevokeLease(context.Background(), h.actor, RevokeLeaseInput{
		LeaseInput: LeaseInput{Location: h.location(), LeaseID: leaseID}, IsForced: forced,
	})
}

type storeState struct {
	dynamicSecrets []models.Record
	leases         []models.LeaseRecord
}

func (h *harness) state() storeState {
	return storeState{dynamicSecrets: h.store.Fake.DynamicSecrets(), leases: h.store.Fake.Leases()}
}

func (h *harness) assertUnchanged(t *testing.T, before storeState) {
	t.Helper()
	if !reflect.DeepEqual(before, h.state()) {
		t.Fatalf("state changed:\nbefore %+v\nafter  %+v", before, h.state())
	}
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("want %d %q, got %v", status, message, err)
	}
}

func TestManualRevokeDeletesTheLeaseAndItsScheduledJob(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")

	result, err := h.revoke(lease.ID(), false)
	if err != nil {
		t.Fatal(err)
	}
	if result.Lease.ID() != lease.ID() || h.lease(t, lease.ID()) != nil {
		t.Fatal("lease should be deleted and returned")
	}
	if len(h.revocations.cancelled) != 1 || h.revocations.cancelled[0] != lease.ID() {
		t.Fatalf("cancelled %v", h.revocations.cancelled)
	}
}

func TestManualRevokeFailureKeepsTheLeaseAndQueuesRetries(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.provider.revoke = failAlways

	result, err := h.revoke(lease.ID(), false)
	if err != nil {
		t.Fatal(err)
	}
	if result.Lease.Status() == nil || result.Lease.StatusDetails() == nil || *result.Lease.StatusDetails() != "connection refused" {
		t.Fatalf("lease should be marked failed: %+v", result.Lease.Record())
	}
	if h.lease(t, lease.ID()) == nil || len(h.revocations.failed) != 1 || len(h.revocations.cancelled) != 0 {
		t.Fatal("lease should be kept with retries queued")
	}
	if h.revocationFailing(t) {
		t.Fatal("a manual failure does not flag the config")
	}
}

func TestForcedRevokeSwallowsTheUpstreamError(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.setRevocationFailing(t, true)
	h.provider.revoke = failAlways

	if _, err := h.revoke(lease.ID(), true); err != nil {
		t.Fatal(err)
	}
	if h.lease(t, lease.ID()) != nil {
		t.Fatal("forced revoke should delete the lease")
	}
	if !h.revocationFailing(t) {
		t.Fatal("a swallowed upstream error must leave the failing flag")
	}
}

func TestManualRevokeClearsAFailingConfig(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.setRevocationFailing(t, true)

	if _, err := h.revoke(lease.ID(), false); err != nil {
		t.Fatal(err)
	}
	if h.revocationFailing(t) {
		t.Fatal("flag should be cleared")
	}
}

func TestForcedRevokeThatSucceededClearsAFailingConfig(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.setRevocationFailing(t, true)

	if _, err := h.revoke(lease.ID(), true); err != nil {
		t.Fatal(err)
	}
	if h.revocationFailing(t) {
		t.Fatal("flag should be cleared")
	}
}

func TestRevokeRejections(t *testing.T) {
	t.Run("without the lease permission", func(t *testing.T) {
		h := newHarness(t)
		lease := h.addLease(t, "entity-1")
		h.ability.denied[ActionLease] = true
		before := h.state()

		_, err := h.revoke(lease.ID(), false)
		assertStatus(t, err, 403, "")
		h.assertUnchanged(t, before)
		if h.provider.revokedCount() != 0 || len(h.revocations.cancelled) != 0 {
			t.Fatal("nothing should be revoked")
		}
	})
	t.Run("unknown lease", func(t *testing.T) {
		h := newHarness(t)
		h.addLease(t, "entity-1")
		before := h.state()
		id := uuid.New()

		_, err := h.revoke(id, false)
		assertStatus(t, err, 404, "Dynamic secret lease with ID '"+id.String()+"' not found")
		h.assertUnchanged(t, before)
	})
	t.Run("unknown project", func(t *testing.T) {
		h := newHarness(t)
		lease := h.addLease(t, "entity-1")
		before := h.state()

		_, err := h.svc.RevokeLease(context.Background(), h.actor, RevokeLeaseInput{
			LeaseInput: LeaseInput{Location: Location{ProjectSlug: "other", Environment: "dev", Path: "/"}, LeaseID: lease.ID()},
		})
		assertStatus(t, err, 404, "Project with slug 'other' not found")
		h.assertUnchanged(t, before)
	})
}

func TestCreateLeaseStoresAndSchedulesTheLease(t *testing.T) {
	h := newHarness(t)

	result, err := h.svc.CreateLease(context.Background(), h.actor, CreateLeaseInput{Location: h.location(), Name: "db"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Lease.ExternalEntityID() != "entity-new" || result.Data["USERNAME"] != "entity-new" {
		t.Fatalf("unexpected lease %+v", result.Lease.Record())
	}
	if len(h.store.Fake.Leases()) != 1 || len(h.revocations.scheduled) != 1 || h.revocations.scheduled[0] != result.Lease.ID() {
		t.Fatal("lease should be stored and its revocation scheduled")
	}
}

func TestCreateLeaseRevokesTheCredentialWhenStoringTheLeaseFails(t *testing.T) {
	for _, revokeFails := range []bool{false, true} {
		h := newHarness(t)
		insertFailed := errors.New("insert failed")
		h.store.createLeaseErr = insertFailed
		if revokeFails {
			h.provider.revoke = failAlways
		}
		before := h.state()

		_, err := h.svc.CreateLease(context.Background(), h.actor, CreateLeaseInput{Location: h.location(), Name: "db"})
		if !errors.Is(err, insertFailed) {
			t.Fatalf("got %v", err)
		}
		if h.provider.revokedCount() != 1 || h.provider.revoked[0] != "entity-new" {
			t.Fatalf("issued credential should be revoked, got %v", h.provider.revoked)
		}
		h.assertUnchanged(t, before)
		if len(h.revocations.scheduled) != 0 {
			t.Fatal("nothing should be scheduled")
		}
	}
}

func TestCreateLeaseRejections(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(h *harness)
		in      func(h *harness) CreateLeaseInput
		status  int
		message string
	}{
		{
			name:    "without a plan",
			setup:   func(h *harness) { *h.licensed = false },
			status:  400,
			message: "Failed to create lease due to plan restriction. Upgrade plan to create dynamic secret.",
		},
		{
			name:   "without the lease permission",
			setup:  func(h *harness) { h.ability.denied[ActionLease] = true },
			status: 403,
		},
		{
			name: "unknown dynamic secret",
			in: func(h *harness) CreateLeaseInput {
				return CreateLeaseInput{Location: h.location(), Name: "missing"}
			},
			status: 404,
		},
		{
			name: "unknown folder",
			in: func(h *harness) CreateLeaseInput {
				return CreateLeaseInput{Location: Location{ProjectSlug: "project", Environment: "prod", Path: "/"}, Name: "db"}
			},
			status: 404,
		},
		{
			name: "TTL above the max TTL",
			setup: func(h *harness) {
				ds, _ := h.store.Fake.FindByID(context.Background(), h.ds.ID())
				rec := ds.Record()
				maxTTL := "1h"
				rec.MaxTTL = &maxTTL
				_, _ = h.store.Fake.Save(context.Background(), models.Restore(rec))
			},
			in: func(h *harness) CreateLeaseInput {
				return CreateLeaseInput{Location: h.location(), Name: "db", TTL: "2h"}
			},
			status:  400,
			message: "TTL cannot be larger than max TTL",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			if tc.setup != nil {
				tc.setup(h)
			}
			in := CreateLeaseInput{Location: h.location(), Name: "db"}
			if tc.in != nil {
				in = tc.in(h)
			}
			before := h.state()

			_, err := h.svc.CreateLease(context.Background(), h.actor, in)
			assertStatus(t, err, tc.status, tc.message)
			h.assertUnchanged(t, before)
			if len(h.revocations.scheduled) != 0 {
				t.Fatal("nothing should be scheduled")
			}
		})
	}
}

func TestCreateLeaseRefusesAboveTheLeaseLimit(t *testing.T) {
	h := newHarness(t)
	h.svc.deps.MaxLeaseLimit = 1
	h.addLease(t, "entity-1")
	before := h.state()

	_, err := h.svc.CreateLease(context.Background(), h.actor, CreateLeaseInput{Location: h.location(), Name: "db"})
	assertStatus(t, err, 400, "Max lease limit reached. Limit: 1")
	h.assertUnchanged(t, before)
}

func TestRenewLeaseMovesTheExpiry(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")

	result, err := h.svc.RenewLease(context.Background(), h.actor, RenewLeaseInput{
		LeaseInput: LeaseInput{Location: h.location(), LeaseID: lease.ID()}, TTL: "2h",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !result.Lease.ExpireAt().After(lease.ExpireAt()) {
		t.Fatal("expiry should move forward")
	}
}

func TestRenewLeaseRejectsWithoutAPlan(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	*h.licensed = false
	before := h.state()

	_, err := h.svc.RenewLease(context.Background(), h.actor, RenewLeaseInput{
		LeaseInput: LeaseInput{Location: h.location(), LeaseID: lease.ID()},
	})
	assertStatus(t, err, 400, "Failed to renew lease due to plan restriction. Upgrade plan to create dynamic secret.")
	h.assertUnchanged(t, before)
}
