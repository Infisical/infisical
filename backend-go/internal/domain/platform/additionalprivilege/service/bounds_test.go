package service

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/permission/casl"
)

func TestAssertGrant_ConditionalDenyOnEitherGrantAction(t *testing.T) {
	grant := casl.Rule{Action: grantActions, Subject: casl.StringList{"identity"}}
	denied := casl.Rule{Action: casl.StringList{grantActions[0]}, Subject: grant.Subject, Inverted: true,
		Conditions: map[string]any{"assignableAction": "secrets:delete"}}
	target := casl.MustAbility(nil)
	asked := []casl.Rule{{Action: casl.StringList{"delete"}, Subject: casl.StringList{"secrets"}}}
	err := assertGrant(casl.MustAbility([]casl.Rule{grant, denied}), target, true, "id", asked, "Failed to create additional privileges")
	require.ErrorContains(t, err, `You do not have permission to grant "delete" action on "secrets" subject`)
	asked[0].Action = casl.StringList{"read"}
	require.NoError(t, assertGrant(casl.MustAbility([]casl.Rule{grant, denied}), target, true, "id", asked, "Failed to create additional privileges"))
	require.Error(t, assertGrant(casl.MustAbility(nil), target, true, "id", nil, "Failed to create additional privileges"))
}
