package membertest_test

import (
	"testing"

	membertest "github.com/infisical/api/internal/domain/agentvault/member/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := membertest.NewFakeStore()
	membertest.RunStoreContract(t, fake, fake)
}
