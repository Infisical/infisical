package server

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestOrgRolesCan_BuiltInAndCustomRoles(t *testing.T) {
	custom := `[["read","audit-logs"],["edit","audit-log-streams"]]`
	inverted := `[["manage","all"],["edit","audit-logs",0,1]]`

	require.True(t, orgRolesCan([]orgRole{{Role: "admin"}}, "edit", orgSubjectAuditLogs))
	require.True(t, orgRolesCan([]orgRole{{Role: "member"}}, "read", orgSubjectAuditLogs))
	require.False(t, orgRolesCan([]orgRole{{Role: "member"}}, "edit", orgSubjectAuditLogs))
	require.False(t, orgRolesCan([]orgRole{{Role: "no-access"}}, "read", orgSubjectAuditLogs))

	require.True(t, orgRolesCan([]orgRole{{Role: "custom", Permissions: &custom}}, "read", orgSubjectAuditLogs))
	require.False(t, orgRolesCan([]orgRole{{Role: "custom", Permissions: &custom}}, "edit", orgSubjectAuditLogs))
	require.True(t, orgRolesCan([]orgRole{{Role: "custom", Permissions: &custom}}, "edit", orgSubjectAuditLogStreams))

	require.True(t, orgRolesCan([]orgRole{{Role: "custom", Permissions: &inverted}}, "read", orgSubjectAuditLogs))
	require.False(t, orgRolesCan([]orgRole{{Role: "custom", Permissions: &inverted}}, "edit", orgSubjectAuditLogs))
}
