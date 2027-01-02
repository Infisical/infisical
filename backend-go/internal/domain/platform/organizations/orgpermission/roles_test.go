package orgpermission_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/permission/casl"
)

func TestBuiltInRoles(t *testing.T) {
	orgID := uuid.New()
	now := time.Now()

	roles := orgpermission.BuiltInRoles(orgID, now)

	require.Len(t, roles, 3)
	require.Equal(t, []string{"admin", "member", "no-access"}, []string{roles[0].Slug, roles[1].Slug, roles[2].Slug})
	require.Equal(t, "b11b49a9-09a9-4443-916a-4246f9ff2c69", roles[0].ID.String())
	require.Equal(t, orgID, roles[1].OrgID)
	require.Empty(t, roles[2].Permissions)

	admin := casl.MustAbility(roles[0].Permissions)
	member := casl.MustAbility(roles[1].Permissions)
	require.True(t, admin.Can(orgpermission.AuditLogsActionEdit, orgpermission.SubjectAuditLogStreams, nil))
	require.True(t, member.Can(orgpermission.AuditLogsActionRead, orgpermission.SubjectAuditLogStreams, nil))
	require.False(t, member.Can(orgpermission.AuditLogsActionEdit, orgpermission.SubjectAuditLogStreams, nil))
	require.True(t, member.Can(orgpermission.GatewayPoolActionAttachGatewayPools, orgpermission.SubjectGatewayPool, nil))
	require.False(t, member.Can(orgpermission.GatewayPoolActionCreateGatewayPools, orgpermission.SubjectGatewayPool, nil))
}

func TestAssertAllowedInSubOrg(t *testing.T) {
	allowed := []casl.Rule{{Action: casl.StringList{"read"}, Subject: casl.StringList{orgpermission.SubjectMember}}}
	refused := append(allowed,
		casl.Rule{Action: casl.StringList{"read"}, Subject: casl.StringList{orgpermission.SubjectSso}},
		casl.Rule{Action: casl.StringList{"edit"}, Subject: casl.StringList{orgpermission.SubjectSso}},
		casl.Rule{Action: casl.StringList{"read"}, Subject: casl.StringList{orgpermission.SubjectBilling}},
	)

	require.NoError(t, orgpermission.AssertAllowedInSubOrg(allowed))
	require.EqualError(t, orgpermission.AssertAllowedInSubOrg(refused), "Suborganization contains invalid permission subjects: sso,billing")
}

func TestLevel(t *testing.T) {
	root := uuid.New()
	sub := orgpermission.Level{OrgID: uuid.New(), RootOrgID: root}
	top := orgpermission.Level{OrgID: root, RootOrgID: root}

	require.True(t, sub.IsSubOrg())
	require.False(t, top.IsSubOrg())
	require.EqualError(t, top.AssertCanLinkGroups(), "Organization membership cannot be created for groups in root organization")
	require.NoError(t, sub.AssertCanLinkGroups())
	require.Error(t, sub.AssertGroupIsLinkable(sub.OrgID, "devs"))
	require.NoError(t, sub.AssertGroupIsLinkable(root, "devs"))
	require.True(t, sub.IsGroupVisible(root))
	require.False(t, sub.IsGroupVisible(uuid.New()))
	require.True(t, sub.IsLinkedFromRoot(root))
}
