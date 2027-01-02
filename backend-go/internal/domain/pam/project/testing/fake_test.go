package pamprojecttest_test

import (
	"testing"

	pamprojecttest "github.com/infisical/api/internal/domain/pam/project/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := pamprojecttest.NewFakeStore()
	pamprojecttest.RunStoreContract(t, fake, fake)
}
