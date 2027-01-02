package pammembershiptest_test

import (
	"testing"

	pammembershiptest "github.com/infisical/api/internal/domain/pam/membership/testing"
)

func TestFakeStoreContract(t *testing.T) {
	s := pammembershiptest.NewFakeStore()
	pammembershiptest.RunStoreContract(t, s, s)
}
