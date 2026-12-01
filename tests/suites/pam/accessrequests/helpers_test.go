package accessrequests_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const (
	roleAdmin     = api.AddPamFolderUserMemberJSONBodyRoleAdmin
	roleConnector = api.AddPamFolderUserMemberJSONBodyRoleConnector
	roleAuditor   = api.AddPamFolderUserMemberJSONBodyRoleAuditor

	statusPending   = "pending"
	statusApproved  = "approved"
	statusRejected  = "rejected"
	statusCancelled = "cancelled"

	approvalRequired = "Access request required"
)

type gated struct {
	tn        *harness.Tenant
	gw        pam.Gateway
	target    *fixture.PostgresTarget
	folder    pam.Folder
	template  pam.Template
	account   pam.Account
	requester *harness.Principal
	approver  *harness.Principal
}

type gatedOptions struct {
	policies   map[string]any
	launchable bool
	noConfig   bool
}

type gatedOption func(*gatedOptions)

func withPolicies(p map[string]any) gatedOption {
	return func(o *gatedOptions) {
		for k, v := range p {
			o.policies[k] = v
		}
	}
}

// launchable connects the gateway, so Infisical issues session certificates for a launch.
func launchable() gatedOption { return func(o *gatedOptions) { o.launchable = true } }

func withoutApprovalConfiguration() gatedOption { return func(o *gatedOptions) { o.noConfig = true } }

func newGated(t *testing.T, tn *harness.Tenant, opts ...gatedOption) gated {
	t.Helper()
	o := gatedOptions{policies: map[string]any{"requires-approval": true}}
	for _, opt := range opts {
		opt(&o)
	}
	gw := pam.NewOfflineGateway(t, tn)
	if o.launchable {
		gw = pam.NewConnectedGateway(t, tn).Gateway
	}
	target := fixture.OpenPostgresTarget(t, tn)
	folder := pam.NewFolder(t, tn)
	tmpl := pam.NewTemplate(t, tn, gw, pam.WithPolicies(o.policies))
	account := pam.NewAccount(t, tn, target, folder, tmpl)
	g := gated{tn: tn, gw: gw, target: target, folder: folder, template: tmpl, account: account}
	g.requester = newMember(t, tn, folder, "requester", roleConnector)
	g.approver = newMember(t, tn, folder, "approver", roleAdmin)
	if !o.noConfig {
		setApprovers(t, tn, folder, g.approver.ID)
	}
	return g
}

func newMember(t *testing.T, tn *harness.Tenant, folder pam.Folder, name string, role api.AddPamFolderUserMemberJSONBodyRole) *harness.Principal {
	t.Helper()
	u := tn.NewUser(t, harness.WithName(name))
	addProductMember(t, tn, u)
	addFolderMember(t, tn, folder, u.ID, role)
	return u
}

func addProductMember(t *testing.T, tn *harness.Tenant, u *harness.Principal) {
	t.Helper()
	res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
		Role:    api.AddPamProductUserMembersJSONBodyRoleMember,
		UserIds: &[]uuid.UUID{u.ID},
	})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "adding a PAM product member: %s", apierr.Body(res.Body))
}

func addFolderMember(t *testing.T, tn *harness.Tenant, folder pam.Folder, userID uuid.UUID, role api.AddPamFolderUserMemberJSONBodyRole) {
	t.Helper()
	res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, userID, api.AddPamFolderUserMemberJSONRequestBody{Role: role})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "adding a folder member: %s", apierr.Body(res.Body))
}

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

func userRefs(ids ...uuid.UUID) []map[string]any {
	refs := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		refs = append(refs, map[string]any{"type": "user", "id": id})
	}
	return refs
}

func configure(t *testing.T, p *harness.Principal, folder pam.Folder, body map[string]any) *api.UpdatePamFolderApprovalConfigurationResponse {
	t.Helper()
	res, err := p.API.UpdatePamFolderApprovalConfigurationWithBodyWithResponse(t.Context(), folder.ID, "application/json", jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func setApprovers(t *testing.T, tn *harness.Tenant, folder pam.Folder, approvers ...uuid.UUID) {
	t.Helper()
	res := configure(t, tn.Admin, folder, map[string]any{"steps": []map[string]any{{"approvers": userRefs(approvers...)}}})
	require.Equalf(t, http.StatusOK, res.StatusCode(), "configuring approvals: %s", apierr.Body(res.Body))
}

func approvalConfiguration(t *testing.T, tn *harness.Tenant, folder pam.Folder) *api.GetPamFolderApprovalConfigurationResponse {
	t.Helper()
	res, err := tn.Admin.API.GetPamFolderApprovalConfigurationWithResponse(t.Context(), folder.ID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the approval configuration returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}

func createRequest(t *testing.T, p *harness.Principal, body map[string]any) *api.CreatePamAccessRequestResponse {
	t.Helper()
	res, err := p.API.CreatePamAccessRequestWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func (g gated) request(t *testing.T, p *harness.Principal, duration string) uuid.UUID {
	t.Helper()
	res := createRequest(t, p, map[string]any{"accountId": g.account.ID, "duration": duration, "reason": "investigating an incident"})
	require.NotNilf(t, res.JSON200, "requesting access returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Request.Id
}

func approve(t *testing.T, p *harness.Principal, requestID uuid.UUID) *api.ApprovePamAccessApprovalRequestResponse {
	t.Helper()
	res, err := p.API.ApprovePamAccessApprovalRequestWithResponse(t.Context(), requestID, api.ApprovePamAccessApprovalRequestJSONRequestBody{})
	require.NoError(t, err)
	return res
}

func mustApprove(t *testing.T, p *harness.Principal, requestID uuid.UUID) {
	t.Helper()
	res := approve(t, p, requestID)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "approving: %s", apierr.Body(res.Body))
}

func approvalRequest(t *testing.T, p *harness.Principal, requestID uuid.UUID) *api.GetPamAccessApprovalRequestResponse {
	t.Helper()
	res, err := p.API.GetPamAccessApprovalRequestWithResponse(t.Context(), requestID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the approval request returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}

func (g gated) status(t *testing.T, requestID uuid.UUID) string {
	t.Helper()
	return approvalRequest(t, g.tn.Admin, requestID).JSON200.Request.Status
}

type grant struct {
	ID           uuid.UUID  `json:"id"`
	RequestID    *uuid.UUID `json:"requestId"`
	Status       string     `json:"status"`
	IsBreakGlass bool       `json:"isBreakGlass"`
	BypassReason *string    `json:"bypassReason"`
	ExpiresAt    *time.Time `json:"expiresAt"`
}

func (g gated) grants(t *testing.T) []grant {
	t.Helper()
	res, err := g.tn.Admin.API.ListPamAccessApprovalGrantsWithResponse(t.Context(), &api.ListPamAccessApprovalGrantsParams{
		Scope: api.ListPamAccessApprovalGrantsParamsScopePamFolder,
		Id:    g.folder.ID,
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing grants returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	var out struct {
		Grants []grant `json:"grants"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &out))
	return out.Grants
}

func (g gated) grantFor(t *testing.T, requestID uuid.UUID) grant {
	t.Helper()
	for _, gr := range g.grants(t) {
		if gr.RequestID != nil && *gr.RequestID == requestID {
			return gr
		}
	}
	require.Failf(t, "no grant", "no grant for request %s", requestID)
	return grant{}
}

func (g gated) access(t *testing.T, p *harness.Principal) *api.PamAccountAccessResponse {
	t.Helper()
	res, err := p.API.PamAccountAccessWithResponse(t.Context(), api.PamAccountAccessJSONRequestBody{Path: g.account.Path()})
	require.NoError(t, err)
	return res
}

func (g gated) requireRefused(t *testing.T, p *harness.Principal) {
	t.Helper()
	res := g.access(t, p)
	require.Equalf(t, http.StatusForbidden, res.StatusCode(), "access: %s", apierr.Body(res.Body))
	require.Equal(t, approvalRequired, apierr.Message(res.Body))
}

func policyBody(folder pam.Folder, name, maxDuration string, steps ...[]uuid.UUID) map[string]any {
	stepBodies := make([]map[string]any, 0, len(steps))
	for _, approvers := range steps {
		stepBodies = append(stepBodies, map[string]any{"requiredApprovals": 1, "approvers": userRefs(approvers...)})
	}
	return map[string]any{
		"scope":       "pam-folder",
		"scopeId":     folder.ID,
		"name":        name,
		"steps":       stepBodies,
		"conditions":  []any{},
		"constraints": map[string]any{"accessDuration": map[string]any{"min": "30s", "max": maxDuration}},
	}
}

func createPolicy(t *testing.T, p *harness.Principal, body map[string]any) *api.CreatePamAccessApprovalPolicyResponse {
	t.Helper()
	res, err := p.API.CreatePamAccessApprovalPolicyWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func mustCreatePolicy(t *testing.T, p *harness.Principal, body map[string]any) uuid.UUID {
	t.Helper()
	res := createPolicy(t, p, body)
	require.NotNilf(t, res.JSON200, "creating the policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Policy.Id
}

func listPolicies(t *testing.T, tn *harness.Tenant, folder pam.Folder) []uuid.UUID {
	t.Helper()
	res, err := tn.Admin.API.ListPamAccessApprovalPoliciesWithResponse(t.Context(), &api.ListPamAccessApprovalPoliciesParams{
		Scope: api.ListPamAccessApprovalPoliciesParamsScopePamFolder,
		Id:    folder.ID,
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing policies returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	ids := make([]uuid.UUID, 0, len(res.JSON200.Policies))
	for _, p := range res.JSON200.Policies {
		ids = append(ids, p.Id)
	}
	return ids
}

func requestCount(t *testing.T, tn *harness.Tenant, folder pam.Folder) int {
	t.Helper()
	res, err := tn.Admin.API.ListPamAccessRequestsWithResponse(t.Context(), &api.ListPamAccessRequestsParams{FolderId: folder.ID})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing access requests returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return int(res.JSON200.TotalCount)
}
