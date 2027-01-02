package approvalconfigtest

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
	"github.com/infisical/api/internal/domain/pam/approvalconfig/store"
)

// Fixtures creates the rows a config needs (folder, workflow integration) and the config itself.
type Fixtures interface {
	NewFolder(t *testing.T) uuid.UUID
	AddConfig(t *testing.T, folderID uuid.UUID, channels []models.NotificationChannel, events []models.NotificationEvent) uuid.UUID
}

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	channels := []models.NotificationChannel{{ID: "C1", Name: "alerts"}}
	events := []models.NotificationEvent{models.EventAccessRequested}

	t.Run("lists a folder's configs oldest first", func(t *testing.T) {
		folder, other := fx.NewFolder(t), fx.NewFolder(t)
		first := fx.AddConfig(t, folder, channels, events)
		second := fx.AddConfig(t, folder, channels, events)
		fx.AddConfig(t, other, channels, events)

		got, err := s.ListByFolder(ctx, folder)
		if err != nil || len(got) != 2 || got[0].ID != first || got[1].ID != second {
			t.Fatalf("ListByFolder = %+v, %v", got, err)
		}
		if got[0].Channels[0] != channels[0] || got[0].Events[0] != events[0] {
			t.Fatalf("config contents: %+v", got[0])
		}
	})

	t.Run("a folder without configs lists none", func(t *testing.T) {
		got, err := s.ListByFolder(ctx, uuid.New())
		if err != nil || got == nil || len(got) != 0 {
			t.Fatalf("ListByFolder = %#v, %v", got, err)
		}
	})

	t.Run("deletes only the named configs", func(t *testing.T) {
		folder := fx.NewFolder(t)
		keep := fx.AddConfig(t, folder, channels, events)
		drop := fx.AddConfig(t, folder, channels, events)
		if err := s.DeleteByIDs(ctx, []uuid.UUID{drop}); err != nil {
			t.Fatal(err)
		}
		got, err := s.ListByFolder(ctx, folder)
		if err != nil || len(got) != 1 || got[0].ID != keep {
			t.Fatalf("after delete = %+v, %v", got, err)
		}
	})
}
