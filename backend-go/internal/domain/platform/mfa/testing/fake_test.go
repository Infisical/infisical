package mfatest_test

import (
	"testing"

	mfatest "github.com/infisical/api/internal/domain/platform/mfa/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	mfatest.RunStoreContract(t, mfatest.NewFakeStore(), mfatest.NewUserID)
}
