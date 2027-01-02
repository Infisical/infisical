package telemetrytest

import "testing"

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, func(_ *testing.T, fixture Fixture) string { return fake.Add(fixture) })
}
