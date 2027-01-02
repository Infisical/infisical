package agentvaulttest_test

import (
	"testing"

	agentvaulttest "github.com/infisical/api/internal/domain/agentvault/agentvault/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := agentvaulttest.NewFake()
	agentvaulttest.RunStoreContract(t, fake, fake)
}
