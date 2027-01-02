package hooktest_test

import (
	"testing"

	hooktest "github.com/infisical/api/internal/domain/agentvault/hook/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := hooktest.NewFakeStore()
	hooktest.RunStoreContract(t, fake, fake)
}
