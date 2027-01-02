package trustediptest

import "testing"

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), "project", "other")
}
