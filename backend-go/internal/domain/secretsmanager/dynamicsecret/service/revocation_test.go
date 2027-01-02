package service

import (
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
)

func TestScheduledRevocationDeletesTheLeaseOfAHealthyConfig(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")

	if err := h.runScheduled(t, lease.ID(), 1); err != nil {
		t.Fatal(err)
	}
	if h.lease(t, lease.ID()) != nil {
		t.Fatal("lease should be deleted")
	}
	if h.revocationFailing(t) || h.store.revocationFlagSet != 0 {
		t.Fatal("a healthy config should not change status")
	}
}

func TestScheduledRevocationHandsOffToRetriesOnlyOnTheFinalAttempt(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.provider.revoke = failAlways

	for attempt := 1; attempt < maxRevocationAttempts; attempt++ {
		if err := h.runScheduled(t, lease.ID(), attempt); !errors.Is(err, errConnectionRefused) {
			t.Fatalf("attempt %d: got %v", attempt, err)
		}
	}
	// Handing off before the last attempt would let the retry job race the scheduled retries.
	if len(h.revocations.failed) != 0 || h.revocationFailing(t) {
		t.Fatal("nothing should be handed off before the final attempt")
	}

	if err := h.runScheduled(t, lease.ID(), maxRevocationAttempts); !errors.Is(err, errConnectionRefused) {
		t.Fatalf("got %v", err)
	}
	if len(h.revocations.failed) != 1 || h.revocations.failed[0] != lease.ID() {
		t.Fatalf("retry queued %v", h.revocations.failed)
	}
	if !h.revocationFailing(t) {
		t.Fatal("config should be flagged as failing")
	}
	stored := h.lease(t, lease.ID())
	if stored == nil || stored.Status() == nil || stored.StatusDetails() == nil {
		t.Fatal("lease should be kept and marked as failed to revoke")
	}
}

func TestScheduledRevocationSucceedsOnALaterAttempt(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.provider.revoke = failOnce()

	if err := h.runScheduled(t, lease.ID(), 1); err == nil {
		t.Fatal("first attempt should fail")
	}
	if err := h.runScheduled(t, lease.ID(), 2); err != nil {
		t.Fatal(err)
	}
	if h.lease(t, lease.ID()) != nil || h.revocationFailing(t) {
		t.Fatal("lease should be revoked and config healthy")
	}
}

func TestScheduledRevocationFlipsToFailedOnceAcrossLeases(t *testing.T) {
	h := newHarness(t)
	first, second := h.addLease(t, "entity-1"), h.addLease(t, "entity-2")
	h.provider.revoke = failAlways

	_ = h.runScheduled(t, first.ID(), maxRevocationAttempts)
	_ = h.runScheduled(t, second.ID(), maxRevocationAttempts)

	if h.store.revocationFlagSet != 1 || !h.revocationFailing(t) {
		t.Fatalf("flag set %d times", h.store.revocationFlagSet)
	}
}

func TestScheduledRevocationFlipsToHealthyOnce(t *testing.T) {
	h := newHarness(t)
	leases := []*models.Lease{h.addLease(t, "entity-1"), h.addLease(t, "entity-2"), h.addLease(t, "entity-3")}
	h.provider.revoke = failOnce()

	_ = h.runScheduled(t, leases[0].ID(), maxRevocationAttempts)
	for _, lease := range leases[1:] {
		if err := h.runScheduled(t, lease.ID(), 1); err != nil {
			t.Fatal(err)
		}
	}
	if h.store.revocationFlagSet != 2 || h.revocationFailing(t) {
		t.Fatalf("flag set %d times, failing=%v", h.store.revocationFlagSet, h.revocationFailing(t))
	}
}

func TestScheduledRevocationIgnoresAFailedFlagUpdate(t *testing.T) {
	h := newHarness(t)
	first, second := h.addLease(t, "entity-1"), h.addLease(t, "entity-2")
	h.store.setFailingErr = errors.New("db pool timeout")
	h.provider.revoke = failOnce()

	if err := h.runScheduled(t, first.ID(), maxRevocationAttempts); !errors.Is(err, errConnectionRefused) {
		t.Fatalf("got %v", err)
	}
	if len(h.revocations.failed) != 1 {
		t.Fatal("retry should still be queued")
	}
	h.setRevocationFailing(t, true)
	if err := h.runScheduled(t, second.ID(), 1); err != nil {
		t.Fatalf("a failed flag update must not fail the revocation: %v", err)
	}
	if h.lease(t, second.ID()) != nil || !h.revocationFailing(t) {
		t.Fatal("lease should be revoked with the flag left as it was")
	}
}

func TestScheduledRevocationWithAStaleLoadFlipsOnlyOnce(t *testing.T) {
	h := newHarness(t)
	stale := false
	h.store.staleFlag = &stale
	first, second := h.addLease(t, "entity-1"), h.addLease(t, "entity-2")
	h.provider.revoke = failAlways

	_ = h.runScheduled(t, first.ID(), maxRevocationAttempts)
	_ = h.runScheduled(t, second.ID(), maxRevocationAttempts)

	if h.store.revocationFlagSet != 1 {
		t.Fatalf("flag set %d times", h.store.revocationFlagSet)
	}
}

func TestScheduledRevocationPicksUpARecoveryAStaleLoadSkipped(t *testing.T) {
	h := newHarness(t)
	first, second := h.addLease(t, "entity-1"), h.addLease(t, "entity-2")
	h.setRevocationFailing(t, true)
	stale := false
	h.store.staleFlag = &stale

	if err := h.runScheduled(t, first.ID(), 1); err != nil {
		t.Fatal(err)
	}
	if !h.revocationFailing(t) {
		t.Fatal("a stale load should not clear the flag")
	}
	h.store.staleFlag = nil
	if err := h.runScheduled(t, second.ID(), 1); err != nil {
		t.Fatal(err)
	}
	if h.revocationFailing(t) || h.store.revocationFlagSet != 1 {
		t.Fatal("the next revocation should clear the flag")
	}
}

func TestScheduledRevocationHandsOffEvenWhenMarkingTheLeaseFails(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.provider.revoke = failAlways
	h.store.saveLeaseErr = errors.New("db pool timeout")

	if err := h.runScheduled(t, lease.ID(), maxRevocationAttempts); !errors.Is(err, errConnectionRefused) {
		t.Fatalf("got %v", err)
	}
	if len(h.revocations.failed) != 1 {
		t.Fatal("retry should be queued")
	}
}

func TestScheduledRevocationOfAMissingLeaseDoesNothing(t *testing.T) {
	h := newHarness(t)
	if err := h.runScheduled(t, uuid.New(), 1); err != nil {
		t.Fatal(err)
	}
	if h.provider.revokedCount() != 0 || h.store.revocationFlagSet != 0 {
		t.Fatal("nothing should happen")
	}
}

func TestRetryRevocationClearsAFailingConfig(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.setRevocationFailing(t, true)

	if err := h.runRetry(t, lease.ID(), 2); err != nil {
		t.Fatal(err)
	}
	if h.revocationFailing(t) || h.lease(t, lease.ID()) != nil {
		t.Fatal("retry success should clear the flag and delete the lease")
	}
}

func TestRetryRevocationGivesUpOnTheLastAttempt(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.provider.revoke = failAlways

	for attempt := 1; attempt <= maxRevocationAttempts; attempt++ {
		if err := h.runRetry(t, lease.ID(), attempt); !errors.Is(err, errConnectionRefused) {
			t.Fatalf("attempt %d: got %v", attempt, err)
		}
		gaveUp := attempt == maxRevocationAttempts
		if (len(h.revocations.emails) == 1) != gaveUp || (len(h.revocations.cancelled) == 1) != gaveUp {
			t.Fatalf("attempt %d: emails %v cancelled %v", attempt, h.revocations.emails, h.revocations.cancelled)
		}
	}
	if len(h.revocations.failed) != 0 || h.store.revocationFlagSet != 0 {
		t.Fatal("retries should not queue more retries or change the config status")
	}
	if h.lease(t, lease.ID()) == nil {
		t.Fatal("the orphaned lease stays for an admin to see")
	}
}

func TestRetryRevocationStillEmailsWhenMarkingTheLeaseFails(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "entity-1")
	h.provider.revoke = failAlways
	h.store.saveLeaseErr = errors.New("db pool timeout")

	if err := h.runRetry(t, lease.ID(), maxRevocationAttempts); !errors.Is(err, errConnectionRefused) {
		t.Fatalf("got %v", err)
	}
	if len(h.revocations.emails) != 1 {
		t.Fatal("admins should be emailed")
	}
}

func TestPruningRevokesEveryLeaseAndStopsAfterAFailure(t *testing.T) {
	h := newHarness(t)
	h.addLease(t, "entity-1")
	h.addLease(t, "entity-2")
	h.addLease(t, "entity-3")
	h.markDeleting(t)
	permissionDenied := errors.New("permission denied")
	h.provider.revoke = func(entityID string) error {
		if entityID == "entity-2" {
			return permissionDenied
		}
		return nil
	}

	if err := h.runPruning(t, 1); !errors.Is(err, permissionDenied) {
		t.Fatalf("got %v", err)
	}
	// The config is now failed-deletion, so the remaining attempts return without revoking.
	for attempt := 2; attempt <= maxRevocationAttempts; attempt++ {
		if err := h.runPruning(t, attempt); err != nil {
			t.Fatal(err)
		}
	}
	if h.provider.revokedCount() != 3 {
		t.Fatalf("revoked %d times", h.provider.revokedCount())
	}
	ds := h.store.Fake.DynamicSecrets()
	if len(ds) != 1 || ds[0].Status == nil || *ds[0].Status != string(models.StatusFailedDeletion) {
		t.Fatalf("config should be kept as failed deletion: %+v", ds)
	}
}

func TestPruningRevokesEveryLeaseWhenCancellingAJobFails(t *testing.T) {
	h := newHarness(t)
	first := h.addLease(t, "entity-1")
	second := h.addLease(t, "entity-2")
	h.markDeleting(t)
	h.revocations.cancelErr = func(id uuid.UUID) error {
		if id == second.ID() {
			return errors.New("redis timeout")
		}
		return nil
	}
	permissionDenied := errors.New("permission denied")
	h.provider.revoke = func(entityID string) error {
		if entityID == first.ExternalEntityID() {
			return permissionDenied
		}
		return nil
	}

	if err := h.runPruning(t, 1); !errors.Is(err, permissionDenied) {
		t.Fatalf("got %v", err)
	}
	if h.provider.revokedCount() != 2 {
		t.Fatalf("revoked %d times", h.provider.revokedCount())
	}
}

func TestPruningDeletesTheConfigWhenEveryRevokeSucceeds(t *testing.T) {
	h := newHarness(t)
	h.addLease(t, "entity-1")
	h.addLease(t, "entity-2")
	h.markDeleting(t)
	h.revocations.cancelErr = func(uuid.UUID) error { return errors.New("redis timeout") }

	if err := h.runPruning(t, 1); err != nil {
		t.Fatal(err)
	}
	if len(h.store.Fake.DynamicSecrets()) != 0 || h.provider.revokedCount() != 2 {
		t.Fatal("config should be deleted after revoking every lease")
	}
}

func TestPruningSkipsAConfigThatIsNotBeingDeleted(t *testing.T) {
	h := newHarness(t)
	h.addLease(t, "entity-1")

	if err := h.runPruning(t, 1); err != nil {
		t.Fatal(err)
	}
	if len(h.store.Fake.DynamicSecrets()) != 1 || h.provider.revokedCount() != 0 {
		t.Fatal("state should be unchanged")
	}
}
