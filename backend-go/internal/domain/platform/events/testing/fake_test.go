package eventstest_test

import (
	"testing"

	eventstest "github.com/infisical/api/internal/domain/platform/events/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	eventstest.RunStoreContract(t, eventstest.NewFakeHarness)
}
