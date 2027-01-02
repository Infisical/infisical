package gatewaytest

import "testing"

func TestFakeGateways_Contract(t *testing.T) {
	fake := NewFake()
	RunGatewayStoreContract(t, fake.Gateways(), FakeFixtures(fake))
}
