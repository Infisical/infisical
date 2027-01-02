package instanceconfigtest

import "testing"

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore())
}
