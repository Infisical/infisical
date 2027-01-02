package accesscontroltest

import "testing"

func TestFakeGrants_Contract(t *testing.T) {
	fake := NewFakeGrants()
	RunGrantsContract(t, fake, fake)
}
