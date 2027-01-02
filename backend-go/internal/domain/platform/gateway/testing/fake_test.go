package gatewaytest

import "testing"

func TestFakeGateways_Contract(t *testing.T) {
	fake := NewFake()
	RunGatewayStoreContract(t, fake.Gateways(), FakeFixtures(fake))
}

func TestFakeRelays_Contract(t *testing.T) {
	fake := NewFake()
	RunRelayStoreContract(t, fake.Relays(), FakeFixtures(fake))
}

func TestFakePools_Contract(t *testing.T) {
	fake := NewFake()
	RunPoolStoreContract(t, fake.Pools(), fake.Gateways(), FakeFixtures(fake))
}
