package accesscontroltest

import "testing"

func TestFakeGrants_Contract(t *testing.T) {
	fake := NewFakeGrants()
	RunGrantsContract(t, fake, fake)
}

func TestFakeRoles_Contract(t *testing.T) {
	fake := NewFakeRoles()
	RunRolesContract(t, fake, fake)
}

func TestFakePrivileges_Contract(t *testing.T) {
	RunPrivilegesContract(t, NewFakePrivileges(), NewFakeGrants())
}
