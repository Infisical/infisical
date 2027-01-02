package secretchangerequesttest

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/store"
)

// Fixtures are a project with two secret-change policies and two users; Seed writes a change request in a folder
// of that project.
type Fixtures struct {
	ProjectID string
	PolicyIDs [2]string
	UserIDs   [2]string
	Seed      func(ctx context.Context, r Request) error
}

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := t.Context()
	count := func(t *testing.T, f models.CountFilter, want models.Counts) {
		t.Helper()
		got, err := s.Count(ctx, f)
		if err != nil {
			t.Fatal(err)
		}
		if *got != want {
			t.Fatalf("Count(%+v) = %+v, want %+v", f, *got, want)
		}
	}

	t.Run("Count is zero for a project without requests", func(t *testing.T) {
		count(t, models.CountFilter{ProjectID: fx.ProjectID}, models.Counts{})
	})

	jane, john := fx.UserIDs[0], fx.UserIDs[1]
	for _, r := range []Request{
		{PolicyID: fx.PolicyIDs[0], RequesterID: jane, Status: models.StatusOpen},
		{PolicyID: fx.PolicyIDs[0], RequesterID: jane, Status: models.StatusClosed},
		{PolicyID: fx.PolicyIDs[1], RequesterID: john, Status: models.StatusOpen, ApproverIDs: []string{jane}},
		{PolicyID: fx.PolicyIDs[1], RequesterID: john, Status: models.StatusClosed},
	} {
		r.ID, r.ProjectID = uuid.NewString(), fx.ProjectID
		if err := fx.Seed(ctx, r); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("Count groups every request of the project by status", func(t *testing.T) {
		count(t, models.CountFilter{ProjectID: fx.ProjectID}, models.Counts{Open: 2, Closed: 2})
	})
	t.Run("Count filters by policy", func(t *testing.T) {
		count(t, models.CountFilter{ProjectID: fx.ProjectID, PolicyID: &fx.PolicyIDs[1]}, models.Counts{Open: 1, Closed: 1})
	})
	t.Run("Count limits a user to requests they made or can approve", func(t *testing.T) {
		count(t, models.CountFilter{ProjectID: fx.ProjectID, VisibleToUserID: &jane}, models.Counts{Open: 2, Closed: 1})
		count(t, models.CountFilter{ProjectID: fx.ProjectID, VisibleToUserID: &john}, models.Counts{Open: 1, Closed: 1})
	})
	t.Run("Count ignores other projects", func(t *testing.T) {
		count(t, models.CountFilter{ProjectID: uuid.NewString()}, models.Counts{})
	})
}
