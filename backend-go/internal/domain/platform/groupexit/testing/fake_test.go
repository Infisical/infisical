package groupexittest

import "testing"

func TestFakeStoreContract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, fake)
}
