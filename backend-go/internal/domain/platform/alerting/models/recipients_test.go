package models

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestRecipientRules(t *testing.T) {
	base := RecipientRules{ProjectID: "project"}
	all := RecipientRules{ProjectID: "project", AllowEmailAddresses: true, AllowProjectAdmins: true, AllowApprovers: true}
	for _, test := range []struct {
		name  string
		rows  []Recipient
		rules RecipientRules
		msg   string
	}{
		{"all kinds", []Recipient{{PrincipalUser, "u"}, {PrincipalGroup, "g"}, {PrincipalEmail, "a@example.test"}, {PrincipalProjectMembers, "project"}, {PrincipalProjectAdmins, "project"}, {PrincipalApprovers, "project"}}, all, ""},
		{"external email", []Recipient{{PrincipalEmail, "a@example.test"}}, base, "doesn't accept email address"},
		{"admins", []Recipient{{PrincipalProjectAdmins, "project"}}, base, "doesn't accept project admins"},
		{"approvers", []Recipient{{PrincipalApprovers, "project"}}, base, "doesn't accept approvers"},
		{"types before duplicates", []Recipient{{PrincipalEmail, "a"}, {PrincipalEmail, "a"}}, base, "doesn't accept email"},
		{"ordered duplicates", []Recipient{{PrincipalUser, "u"}, {PrincipalUser, "u"}, {PrincipalGroup, "g"}, {PrincipalUser, "u"}, {PrincipalGroup, "g"}}, base, "Duplicate recipients: u, g"},
		{"case-insensitive email", []Recipient{{PrincipalEmail, "a@example.test"}, {PrincipalEmail, "A@example.test"}}, all, "Duplicate recipients: A@example.test"},
		{"same ID different types", []Recipient{{PrincipalUser, "u"}, {PrincipalGroup, "u"}}, base, ""},
		{"duplicates before scope", []Recipient{{PrincipalProjectMembers, "foreign"}, {PrincipalProjectMembers, "foreign"}}, base, "Duplicate recipients"},
		{"empty", nil, base, ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, err := NewRecipients(test.rows, test.rules)
			if test.msg != "" {
				require.ErrorContains(t, err, test.msg)
				return
			}
			require.NoError(t, err)
			require.Equal(t, len(test.rows), got.Size())
		})
	}
	for typ, label := range map[PrincipalType]string{PrincipalProjectMembers: "All project members", PrincipalProjectAdmins: "Project admins", PrincipalApprovers: "All approvers"} {
		rows := []Recipient{{typ, "foreign"}}
		_, err := NewRecipients(rows, all)
		require.ErrorContains(t, err, label+" must refer to the alert's own project")
		org := all
		org.ProjectID = ""
		_, err = NewRecipients(rows, org)
		require.ErrorContains(t, err, label+" can only be notified by a project alert")
	}
}

func TestRecipientsDistinctAndIsolated(t *testing.T) {
	records := []Recipient{{PrincipalUser, "u"}, {PrincipalUser, "u"}, {PrincipalGroup, "other"}, {PrincipalUser, "v"}}
	got := RestoreRecipients(records)
	records[0].ID = "modified"
	out := got.Records()
	out[0].ID = "modified"
	require.Equal(t, []string{"u", "v"}, got.IDsOf(PrincipalUser))
	require.Equal(t, []string{"other"}, got.IDsOf(PrincipalGroup))
	require.Equal(t, []Recipient{}, (Recipients{}).Records())
}
