package pkialerttest

import "testing"

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, s)
}
