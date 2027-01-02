package insightstest_test

import (
	"testing"

	insightstest "github.com/infisical/api/internal/domain/secretsmanager/insights/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := insightstest.NewFakeStore()
	insightstest.RunStoreContract(t, fake, fake)
}
