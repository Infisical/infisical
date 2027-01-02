package orginvitetest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeContract(t *testing.T) { RunStoreContract(t, NewFakeStore(), uuid.New()) }
