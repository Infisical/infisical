package iacmanagementtest_test

import (
	"testing"

	iacmanagementtest "github.com/infisical/api/internal/domain/iac/iacmanagement/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := iacmanagementtest.NewFake()
	iacmanagementtest.RunStoreContract(t, fake.Stores(), iacmanagementtest.FakeFixtures(fake))
}
