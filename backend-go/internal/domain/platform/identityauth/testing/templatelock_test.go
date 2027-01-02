package identityauthtest_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	identityauthtest "github.com/infisical/api/internal/domain/platform/identityauth/testing"
)

func TestFakeTemplateLocks_Contract(t *testing.T) {
	fake := identityauthtest.NewFakeTemplateLocks()
	identityauthtest.RunTemplateLockContract(t, fake, func(*testing.T) (uuid.UUID, time.Time) {
		id, updatedAt := uuid.New(), time.Now().UTC()
		fake.Put(id, updatedAt)
		return id, updatedAt
	})
}
