package discoverytest_test

import (
	"testing"

	discoverytest "github.com/infisical/api/internal/domain/pam/discovery/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	f := discoverytest.NewFakeStore()
	discoverytest.RunStoreContract(t, f, f.Fixtures())
}
