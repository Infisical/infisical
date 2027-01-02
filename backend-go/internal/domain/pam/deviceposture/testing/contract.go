package deviceposturetest

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/deviceposture/models"
	"github.com/infisical/api/internal/domain/pam/deviceposture/store"
)

// Owner is an existing project, account and user a verification can belong to.
type Owner struct {
	ProjectID string
	AccountID uuid.UUID
	UserID    uuid.UUID
}

func RunStoreContract(t *testing.T, s store.Store, newOwner func(t *testing.T) Owner) {
	ctx := t.Context()

	t.Run("create then find", func(t *testing.T) {
		o := newOwner(t)
		code := "ABCD-EFGH"
		completed := time.Now().UTC().Truncate(time.Millisecond)
		in := models.Restore(&models.Record{ID: uuid.New(), ProjectID: o.ProjectID, AccountID: o.AccountID, UserID: o.UserID,
			Code: &code, AccessType: "session", Status: models.StatusFailed, ExpiresAt: completed.Add(5 * time.Minute),
			CompletedAt: &completed, Checks: []models.CheckResult{{Provider: "sentinelone", Check: models.CheckApprovedDevice,
				Label: "Approved Device", Passed: false, Detail: "other serial"}}})
		if _, err := s.Create(ctx, in); err != nil {
			t.Fatal(err)
		}
		got, err := s.FindByID(ctx, in.ID())
		if err != nil || got == nil {
			t.Fatalf("FindByID = %v %v", got, err)
		}
		r := got.Record()
		if !got.StartedBy(o.ProjectID, o.UserID) || r.Status != models.StatusFailed || r.Code == nil || *r.Code != code ||
			len(r.Checks) != 1 || r.Checks[0].Check != models.CheckApprovedDevice || r.CompletedAt == nil || r.CreatedAt.IsZero() {
			t.Fatalf("record = %+v", r)
		}
	})

	t.Run("missing verification is nil, nil", func(t *testing.T) {
		got, err := s.FindByID(ctx, uuid.New())
		if err != nil || got != nil {
			t.Fatalf("got %v %v", got, err)
		}
	})

	t.Run("a taken code is refused", func(t *testing.T) {
		o := newOwner(t)
		code := "TAKE-" + uuid.NewString()[:4]
		newPending := func() *models.Verification {
			return models.Restore(&models.Record{ID: uuid.New(), ProjectID: o.ProjectID, AccountID: o.AccountID, UserID: o.UserID,
				Code: &code, AccessType: "session", Status: models.StatusPending, ExpiresAt: time.Now().Add(time.Minute)})
		}
		if _, err := s.Create(ctx, newPending()); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, newPending()); !errors.Is(err, store.ErrCodeTaken) {
			t.Fatalf("second create = %v", err)
		}
	})
}
