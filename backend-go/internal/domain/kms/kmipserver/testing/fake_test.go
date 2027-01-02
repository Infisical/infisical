package kmipservertest_test

import (
	"testing"

	"github.com/google/uuid"

	kmipservertest "github.com/infisical/api/internal/domain/kms/kmipserver/testing"
)

func TestFakeStoreContract(t *testing.T) {
	kmipservertest.RunStoreContract(t, kmipservertest.NewFakeStore(), uuid.New(), uuid.New())
}
