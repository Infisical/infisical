package orgstatstest

import (
	"strconv"
	"testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	orgs := 0
	RunStoreContract(t, fake,
		func(*testing.T) string { orgs++; return "org-" + strconv.Itoa(orgs) },
		func(_ *testing.T, project FakeProject) { fake.AddProject(project) })
}
