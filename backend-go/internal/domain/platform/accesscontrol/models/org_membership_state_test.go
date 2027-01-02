package models

import "testing"

func TestOrgMembershipState_AllowsSignIn(t *testing.T) {
	cases := []struct {
		name    string
		status  string
		active  bool
		signIn  bool
		pending bool
	}{
		{"accepted and active", OrgMembershipAccepted, true, true, false},
		{"invited", OrgMembershipInvited, true, false, true},
		{"deactivated", OrgMembershipAccepted, false, false, false},
		{"no status (group or identity row)", "", true, true, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			state := OrgMembershipStateOf(tc.status, tc.active)
			if state.AllowsSignIn() != tc.signIn {
				t.Errorf("AllowsSignIn = %v, want %v", state.AllowsSignIn(), tc.signIn)
			}
			if state.IsPendingInvitation() != tc.pending {
				t.Errorf("IsPendingInvitation = %v, want %v", state.IsPendingInvitation(), tc.pending)
			}
		})
	}
}
