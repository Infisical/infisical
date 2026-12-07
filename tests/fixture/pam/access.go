package pam

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// NewFolderUser adds a user to PAM and, unless role is empty, to the folder with that role.
func NewFolderUser(tt *testing.T, tn *harness.Tenant, folder Folder, role api.AddPamFolderUserMemberJSONBodyRole) *harness.Principal {
	tt.Helper()
	u := tn.NewUser(tt, harness.WithName("u"+id.Short()))
	product, err := tn.Admin.API.AddPamProductUserMembersWithResponse(tt.Context(), api.AddPamProductUserMembersJSONRequestBody{
		Role: api.AddPamProductUserMembersJSONBodyRoleMember, UserIds: &[]uuid.UUID{u.ID},
	})
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, product.StatusCode(), "adding a PAM product member: %s", apierr.Body(product.Body))
	if role == "" {
		return u
	}
	res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(tt.Context(), folder.ID, u.ID,
		api.AddPamFolderUserMemberJSONRequestBody{Role: role})
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "adding a folder member: %s", apierr.Body(res.Body))
	return u
}

// breakGlass users may approve their own requests.
func SetApprovers(tt *testing.T, tn *harness.Tenant, folder Folder, approvers []*harness.Principal, breakGlass ...*harness.Principal) {
	tt.Helper()
	body := map[string]any{"steps": []map[string]any{{"approvers": userRefs(approvers)}}}
	if len(breakGlass) > 0 {
		body["breakGlassUsers"] = userRefs(breakGlass)
	}
	res, err := tn.Admin.API.UpdatePamFolderApprovalConfigurationWithBodyWithResponse(tt.Context(), folder.ID, "application/json", JSONBody(tt, body))
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "configuring approvals: %s", apierr.Body(res.Body))
}

func userRefs(users []*harness.Principal) []map[string]any {
	refs := make([]map[string]any, 0, len(users))
	for _, u := range users {
		refs = append(refs, map[string]any{"type": "user", "id": u.ID})
	}
	return refs
}

// RequestAccess asks for an hour of access to the account and returns the request.
func RequestAccess(tt *testing.T, p *harness.Principal, acct Account, reason string) uuid.UUID {
	tt.Helper()
	res, err := p.API.CreatePamAccessRequestWithBodyWithResponse(tt.Context(), "application/json",
		JSONBody(tt, map[string]any{"accountId": acct.ID, "duration": "1h", "reason": reason}))
	require.NoError(tt, err)
	require.NotNilf(tt, res.JSON200, "requesting access returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Request.Id
}

// Approve approves the access request as p.
func Approve(tt *testing.T, p *harness.Principal, requestID uuid.UUID) {
	tt.Helper()
	res, err := p.API.ApprovePamAccessApprovalRequestWithResponse(tt.Context(), requestID, api.ApprovePamAccessApprovalRequestJSONRequestBody{})
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "approving: %s", apierr.Body(res.Body))
}

// GrantFor returns the grant an approved request produced on the folder.
func GrantFor(tt *testing.T, tn *harness.Tenant, folder Folder, requestID uuid.UUID) uuid.UUID {
	tt.Helper()
	res, err := tn.Admin.API.ListPamAccessApprovalGrantsWithResponse(tt.Context(), &api.ListPamAccessApprovalGrantsParams{
		Scope: api.ListPamAccessApprovalGrantsParamsScopePamFolder, Id: folder.ID,
	})
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "listing grants: %s", apierr.Body(res.Body))
	var out struct {
		Grants []struct {
			ID        uuid.UUID  `json:"id"`
			RequestID *uuid.UUID `json:"requestId"`
		} `json:"grants"`
	}
	require.NoError(tt, json.Unmarshal(res.Body, &out))
	for _, g := range out.Grants {
		if g.RequestID != nil && *g.RequestID == requestID {
			return g.ID
		}
	}
	require.Failf(tt, "no grant", "no grant for request %s: %s", requestID, apierr.Body(res.Body))
	return uuid.Nil
}
