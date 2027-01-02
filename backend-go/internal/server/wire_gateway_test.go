package server

import (
	"testing"

	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	"github.com/infisical/api/internal/platform/permission"
)

func TestGatewayGrantsAllow(t *testing.T) {
	custom := func(rules string) permission.OrgGrant {
		return permission.OrgGrant{Role: orgRoleCustom, Permissions: &rules}
	}
	cases := []struct {
		name    string
		grants  []permission.OrgGrant
		action  gatewayservice.Action
		subject gatewayservice.Subject
		want    bool
	}{
		{"admin may delete pools", []permission.OrgGrant{{Role: orgRoleAdmin}}, gatewayservice.ActionDeleteGatewayPools, gatewayservice.SubjectGatewayPool, true},
		{"member may list pools", []permission.OrgGrant{{Role: orgRoleMember}}, gatewayservice.ActionListGatewayPools, gatewayservice.SubjectGatewayPool, true},
		{"member may attach pools", []permission.OrgGrant{{Role: orgRoleMember}}, gatewayservice.ActionAttachGatewayPools, gatewayservice.SubjectGatewayPool, true},
		{"member may not create pools", []permission.OrgGrant{{Role: orgRoleMember}}, gatewayservice.ActionCreateGatewayPools, gatewayservice.SubjectGatewayPool, false},
		{"member may create gateways", []permission.OrgGrant{{Role: orgRoleMember}}, gatewayservice.ActionCreateGateways, gatewayservice.SubjectGateway, true},
		{"member may not delete gateways", []permission.OrgGrant{{Role: orgRoleMember}}, gatewayservice.ActionDeleteGateways, gatewayservice.SubjectGateway, false},
		{"member may edit relays", []permission.OrgGrant{{Role: orgRoleMember}}, gatewayservice.ActionEditRelays, gatewayservice.SubjectRelay, true},
		{"member may not delete relays", []permission.OrgGrant{{Role: orgRoleMember}}, gatewayservice.ActionDeleteRelays, gatewayservice.SubjectRelay, false},
		{"no-access holds nothing", []permission.OrgGrant{{Role: "no-access"}}, gatewayservice.ActionListGateways, gatewayservice.SubjectGateway, false},
		{"custom role with the action", []permission.OrgGrant{custom(`[["create-gateway-pools,list-gateway-pools","gateway-pool"]]`)}, gatewayservice.ActionCreateGatewayPools, gatewayservice.SubjectGatewayPool, true},
		{"custom role for another subject", []permission.OrgGrant{custom(`[["create-gateways","gateway"]]`)}, gatewayservice.ActionCreateGatewayPools, gatewayservice.SubjectGatewayPool, false},
		{"custom manage all", []permission.OrgGrant{custom(`[["manage","all"]]`)}, gatewayservice.ActionDeleteRelays, gatewayservice.SubjectRelay, true},
		{"a later inverted rule wins", []permission.OrgGrant{custom(`[["manage","all"],["delete-relays","relay",0,1]]`)}, gatewayservice.ActionDeleteRelays, gatewayservice.SubjectRelay, false},
		{"grants add up", []permission.OrgGrant{{Role: "no-access"}, custom(`[["edit-gateway-pools","gateway-pool"]]`)}, gatewayservice.ActionEditGatewayPools, gatewayservice.SubjectGatewayPool, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := gatewayGrantsAllow(tc.grants, tc.action, tc.subject); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}
