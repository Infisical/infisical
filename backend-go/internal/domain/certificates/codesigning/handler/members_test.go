package handler_test

import (
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/handler"
	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	codesigningtest "github.com/infisical/api/internal/domain/certificates/codesigning/testing"
)

func (h *harness) seedUser(t *testing.T, email string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	first := "Ada"
	h.store.SeedUser(codesigningtest.FakeUser{ID: id, FirstName: &first, Email: &email, Username: email})
	ref := models.MemberRef{Kind: models.MemberUser, ID: id}
	h.store.SeedOrgMembership(h.org, ref, true)
	h.store.SeedProjectMembership("project-1", ref)
	return id
}

func TestAddSignerUserMembers(t *testing.T) {
	h := newHarness(t)
	id := h.seedUser(t, "ada@example.com")
	path := "/" + h.signer.ID.String() + "/users"

	code, body := h.do(t, http.MethodPost, path, `{"emails":["ada@example.com","nobody@example.com"]}`)
	require.Equal(t, http.StatusOK, code, body)
	memberships := body["memberships"].([]any)
	require.Len(t, memberships, 1)
	m := memberships[0].(map[string]any)
	require.Equal(t, id.String(), m["actorUserId"])
	require.Nil(t, m["actorIdentityId"])
	require.Equal(t, "operator", m["role"])
	require.Equal(t, map[string]any{"name": "Ada", "email": "ada@example.com", "username": "ada@example.com"}, m["details"])
	require.Equal(t, []any{"nobody@example.com"}, body["unresolved"])
	require.Equal(t, []any{}, body["skipped"])
	event := h.audit.events[len(h.audit.events)-1]
	require.Equal(t, handler.AuditAddMember, event.Type)
	require.Equal(t, 1, *event.Member.Added)
	require.Equal(t, []string{id.String()}, event.Member.UserIDs)
	require.Equal(t, []handler.TelemetryEvent{handler.TelemetryMemberAdded}, h.telemetry.events)

	code, body = h.do(t, http.MethodGet, path, "")
	require.Equal(t, http.StatusOK, code)
	require.Len(t, body["memberships"].([]any), 1)

	code, body = h.do(t, http.MethodGet, "/"+h.signer.ID.String()+"/effective-users", "")
	require.Equal(t, http.StatusOK, code)
	member := body["members"].([]any)[0].(map[string]any)
	require.Equal(t, true, member["isDirect"])
	require.Equal(t, []any{}, member["viaGroupIds"])
}

func TestAddSignerUserMembers_Validation(t *testing.T) {
	h := newHarness(t)
	path := "/" + h.signer.ID.String() + "/users"
	for _, body := range []string{`{}`, `{"emails":["Ada@example.com"]}`, `{"userIds":["x"]}`, `{"userIds":["` + uuid.NewString() + `"],"role":"owner"}`} {
		code, res := h.do(t, http.MethodPost, path, body)
		require.Equal(t, http.StatusUnprocessableEntity, code, body)
		require.Equal(t, "ValidationFailure", res["error"])
	}
	require.Empty(t, h.audit.events)
}

func TestSignerGroupMemberLifecycle(t *testing.T) {
	h := newHarness(t)
	group := models.MemberRef{Kind: models.MemberGroup, ID: uuid.New()}
	h.store.SeedGroup(codesigningtest.FakeGroup{ID: group.ID, Name: "Release", Slug: "release"})
	h.store.SeedOrgMembership(h.org, group, true)
	h.store.SeedProjectMembership("project-1", group)
	base := "/" + h.signer.ID.String() + "/groups"

	code, body := h.do(t, http.MethodPost, base, `{"groupId":"`+group.ID.String()+`","role":"admin"}`)
	require.Equal(t, http.StatusOK, code, body)
	require.Equal(t, group.ID.String(), body["actorGroupId"])
	require.Equal(t, map[string]any{"name": "Release", "slug": "release"}, body["details"])
	membershipID := body["membershipId"]

	code, body = h.do(t, http.MethodPatch, base+"/"+group.ID.String(), `{"role":"auditor"}`)
	require.Equal(t, http.StatusOK, code, body)
	require.Equal(t, "auditor", body["membership"].(map[string]any)["role"])

	code, body = h.do(t, http.MethodDelete, base+"/"+group.ID.String(), "")
	require.Equal(t, http.StatusOK, code, body)
	require.Equal(t, map[string]any{"membershipId": membershipID, "signerId": h.signer.ID.String()}, body)

	code, body = h.do(t, http.MethodDelete, base+"/"+group.ID.String(), "")
	require.Equal(t, http.StatusNotFound, code)
	require.Equal(t, "No signer membership found for group '"+group.ID.String()+"' on signer '"+h.signer.ID.String()+"'.", body["message"])

	var types []handler.AuditEventType
	for _, e := range h.audit.events {
		types = append(types, e.Type)
	}
	require.Equal(t, []handler.AuditEventType{handler.AuditAddMember, handler.AuditUpdateMember, handler.AuditRemoveMember}, types)
}
