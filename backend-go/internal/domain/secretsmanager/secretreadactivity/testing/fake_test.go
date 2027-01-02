package secretreadactivitytest

import "testing"

func TestFakeStore_Contract(t *testing.T) { RunStoreContract(t, NewFake()) }
