package announcementtest_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/announcement/models"
	announcementtest "github.com/infisical/api/internal/domain/platform/announcement/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	first, second := uuid.New(), uuid.New()
	now := time.Now()
	st := announcementtest.NewFakeStore(map[uuid.UUID]models.UserState{first: {CreatedAt: now}, second: {CreatedAt: now}})
	announcementtest.RunStoreContract(t, st, first, second, now)
}
