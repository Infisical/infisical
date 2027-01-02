package usagereporttest

import "testing"

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, func(_ *testing.T, user FakeUser) { fake.AddUser(user) })
}
