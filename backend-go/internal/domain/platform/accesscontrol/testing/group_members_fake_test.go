package accesscontroltest

import "testing"

func TestFakeGroupMembers_Contract(t *testing.T) {
	fake := NewFakeGroupMembers()
	RunGroupMembersContract(t, fake, fake)
}

func TestFakeIdentityAttributes_Contract(t *testing.T) {
	fake := NewFakeIdentityAttributes()
	RunIdentityAttributesContract(t, fake, fake)
}
