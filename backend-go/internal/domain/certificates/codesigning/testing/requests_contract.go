package codesigningtest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
)

func runRequestContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()
	base := time.Now().Add(-time.Hour).UTC().Truncate(time.Millisecond)
	past, future := base.Add(-time.Hour), base.Add(48*time.Hour)

	project, org := fx.NewProject(t)
	signer := fx.NewSigner(t, models.Record{ProjectID: project, Name: "requests", Status: models.StatusActive, CreatedAt: base, UpdatedAt: base})
	other := fx.NewSigner(t, models.Record{ProjectID: project, Name: "other", Status: models.StatusActive, CreatedAt: base, UpdatedAt: base})
	seed := func(signerID uuid.UUID, status string, minute int, grant *models.GrantOutcome, used int) uuid.UUID {
		return fx.NewSignerRequest(t, SignerRequestFixture{
			ProjectID: project, OrgID: org, SignerID: signerID, Status: status, CreatedAt: base.Add(time.Duration(minute) * time.Minute),
			Grant: grant, MaxSignings: ptrTo(5), UsedSignings: used,
		})
	}
	pending := seed(signer.ID, "pending", 1, nil, 0)
	approved := seed(signer.ID, "approved", 2, &models.GrantOutcome{Status: "active", ExpiresAt: &future}, 2)
	lapsed := seed(signer.ID, "approved", 3, &models.GrantOutcome{Status: "active", ExpiresAt: &past}, 0)
	revokedAt := base
	revoked := seed(signer.ID, "approved", 4, &models.GrantOutcome{Status: "revoked", ExpiresAt: &future, RevokedAt: &revokedAt}, 0)
	seed(other.ID, "pending", 5, nil, 0)

	t.Run("lists a signer's requests newest first with access status and usage", func(t *testing.T) {
		got, err := s.ListRequests(ctx, project, signer.ID, &store.RequestQuery{Limit: 10})
		if err != nil {
			t.Fatal(err)
		}
		want := []struct {
			id     uuid.UUID
			status string
		}{{revoked, "cancelled"}, {lapsed, "expired"}, {approved, "approved"}, {pending, "pending"}}
		if len(got) != len(want) {
			t.Fatalf("got %d requests, want %d", len(got), len(want))
		}
		for i, w := range want {
			if got[i].ID != w.id || got[i].AccessStatus != w.status {
				t.Fatalf("row %d: got %s/%s, want %s/%s", i, got[i].ID, got[i].AccessStatus, w.id, w.status)
			}
		}
		if got[2].UsedSignings != 2 || got[2].MaxSignings == nil || *got[2].MaxSignings != 5 || got[2].GrantStatus == nil {
			t.Fatalf("approved row: %+v", got[2])
		}
		if got[3].GrantStatus != nil || got[3].MaxSignings != nil {
			t.Fatalf("pending row carries a grant: %+v", got[3])
		}
	})

	t.Run("filters by access status and pages", func(t *testing.T) {
		got, err := s.ListRequests(ctx, project, signer.ID, &store.RequestQuery{Limit: 10, AccessStatuses: []string{"cancelled", "rejected", "pending"}})
		if err != nil || len(got) != 2 || got[0].ID != revoked || got[1].ID != pending {
			t.Fatalf("filtered: %+v %v", got, err)
		}
		n, err := s.CountRequests(ctx, project, signer.ID, []string{"expired"})
		if err != nil || n != 1 {
			t.Fatalf("CountRequests(expired) = %d %v", n, err)
		}
		n, err = s.CountRequests(ctx, project, signer.ID, nil)
		if err != nil || n != 4 {
			t.Fatalf("CountRequests = %d %v", n, err)
		}
		page, err := s.ListRequests(ctx, project, signer.ID, &store.RequestQuery{Offset: 1, Limit: 2})
		if err != nil || len(page) != 2 || page[0].ID != lapsed || page[1].ID != approved {
			t.Fatalf("page: %+v %v", page, err)
		}
	})
}

func ptrTo[T any](v T) *T { return &v }
