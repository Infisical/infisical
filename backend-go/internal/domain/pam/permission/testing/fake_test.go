package pampermissiontest_test

import (
	"testing"

	pampermissiontest "github.com/infisical/api/internal/domain/pam/permission/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := pampermissiontest.NewFakeStore()
	pampermissiontest.RunStoreContract(t, fake, fake)
}
