package allowedappstest_test

import (
	"testing"

	allowedappstest "github.com/infisical/api/internal/domain/agentvault/allowedapps/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := allowedappstest.NewFakeStore()
	allowedappstest.RunStoreContract(t, fake, fake)
}
