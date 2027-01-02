package pamfoldertest

import "testing"

func TestFakeStoreContract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, s)
}
