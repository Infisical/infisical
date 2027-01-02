package service_test

import (
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/service"
)

func TestProjectMemberships(t *testing.T) {
	e := newEnv(t)
	engineers, designers := e.store.NewGroup(e.org, "engineers"), e.store.NewGroup(e.org, "designers")
	projectID := e.store.NewProject(e.org, "payments")
	e.projects.readable[projectID] = true
	for _, g := range []uuid.UUID{engineers, designers} {
		e.store.AddGroupToProject(g, projectID)
	}
	e.store.GrantProjectRole(engineers, projectID, "admin")
	e.store.GrantCustomProjectRole(designers, projectID, "reviewer")

	memberships, err := e.svc.ListProjectMemberships(t.Context(), e.actor, projectID)
	if err != nil {
		t.Fatal(err)
	}
	if len(memberships) != 2 || memberships[0].Group.ID != designers || memberships[1].Group.ID != engineers {
		t.Fatalf("memberships = %+v", memberships)
	}

	got, err := e.svc.GetProjectMembership(t.Context(), e.actor, projectID, engineers.String())
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != memberships[1].ID || got.Roles[0].Role != "admin" {
		t.Fatalf("membership = %+v", got)
	}

	t.Run("a group outside the project is not found", func(t *testing.T) {
		outsider := e.store.NewGroup(e.org, "outsiders")
		_, err := e.svc.GetProjectMembership(t.Context(), e.actor, projectID, outsider.String())
		if status(err) != http.StatusNotFound || err.Error() != "Group membership not found" {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("permission is checked before the lookup", func(t *testing.T) {
		hidden := e.store.NewProject(e.org, "hidden")
		e.store.AddGroupToProject(engineers, hidden)
		e.store.GrantProjectRole(engineers, hidden, "member")
		if _, err := e.svc.ListProjectMemberships(t.Context(), e.actor, hidden); status(err) != http.StatusForbidden {
			t.Fatalf("list err = %v", err)
		}
		for _, groupID := range []string{engineers.String(), uuid.NewString(), "not-a-uuid"} {
			if _, err := e.svc.GetProjectMembership(t.Context(), e.actor, hidden, groupID); status(err) != http.StatusForbidden {
				t.Fatalf("get %s err = %v", groupID, err)
			}
			_, _, err := e.svc.ListProjectGroupUsers(t.Context(), e.actor, &service.ListProjectGroupUsersInput{ProjectID: hidden, GroupID: groupID})
			if status(err) != http.StatusForbidden {
				t.Fatalf("users %s err = %v", groupID, err)
			}
		}
	})

	t.Run("a group ID that is not a UUID fails as the database would", func(t *testing.T) {
		if _, err := e.svc.GetProjectMembership(t.Context(), e.actor, projectID, "not-a-uuid"); status(err) != http.StatusInternalServerError {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestListProjectGroupUsers(t *testing.T) {
	e := newEnv(t)
	groupID := e.store.NewGroup(e.org, "engineers")
	projectID := e.store.NewProject(e.org, "payments")
	e.projects.readable[projectID] = true
	alice := e.store.NewUser(e.org, "alice")
	e.store.NewUser(e.org, "bob")
	e.store.NewUser(e.store.NewOrg(), "mallory")
	e.store.AddUserToGroup(groupID, alice)

	users, total, err := e.svc.ListProjectGroupUsers(t.Context(), e.actor, &service.ListProjectGroupUsersInput{
		ProjectID: projectID, GroupID: groupID.String(), Limit: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 || len(users) != 2 || !users[0].IsPartOfGroup || users[1].IsPartOfGroup {
		t.Fatalf("users = %+v (total %d)", users, total)
	}

	// The group is never looked up, so an unknown one lists the organization with no members.
	users, total, err = e.svc.ListProjectGroupUsers(t.Context(), e.actor, &service.ListProjectGroupUsersInput{
		ProjectID: projectID, GroupID: uuid.NewString(), Limit: 10,
	})
	if err != nil || total != 2 || users[0].IsPartOfGroup {
		t.Fatalf("unknown group: users = %+v (total %d), err = %v", users, total, err)
	}
}
