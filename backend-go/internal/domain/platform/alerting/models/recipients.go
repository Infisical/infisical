package models

import (
	"slices"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

type Recipient struct {
	Type PrincipalType
	ID   string
}

type RecipientRules struct {
	ProjectID           string
	AllowEmailAddresses bool
	AllowProjectAdmins  bool
	AllowApprovers      bool
}

type Recipients struct{ rows []Recipient }

func NewRecipients(rows []Recipient, rules RecipientRules) (Recipients, error) {
	if err := AssertRecipientTypesAllowed(rows, rules); err != nil {
		return Recipients{}, err
	}
	seen := make(map[string]bool, len(rows))
	var duplicates []string
	for _, r := range rows {
		key := r.Key()
		if seen[key] && !slices.Contains(duplicates, r.ID) {
			duplicates = append(duplicates, r.ID)
		}
		seen[key] = true
	}
	if len(duplicates) > 0 {
		return Recipients{}, errutil.BadRequest("Duplicate recipients: %s", strings.Join(duplicates, ", "))
	}
	for _, r := range rows {
		var label string
		switch r.Type {
		case PrincipalProjectMembers:
			label = "All project members"
		case PrincipalProjectAdmins:
			label = "Project admins"
		case PrincipalApprovers:
			label = "All approvers"
		default:
			continue
		}
		if rules.ProjectID == "" {
			return Recipients{}, errutil.BadRequest("%s can only be notified by a project alert", label)
		}
		if r.ID != rules.ProjectID {
			return Recipients{}, errutil.BadRequest("%s must refer to the alert's own project", label)
		}
	}
	return RestoreRecipients(rows), nil
}
func AssertRecipientTypesAllowed(rows []Recipient, rules RecipientRules) error {
	for _, check := range []struct {
		allowed bool
		typ     PrincipalType
		msg     string
	}{
		{rules.AllowEmailAddresses, PrincipalEmail, "This alert type doesn't accept email address recipients"},
		{rules.AllowProjectAdmins, PrincipalProjectAdmins, "This alert type doesn't accept project admins as recipients"},
		{rules.AllowApprovers, PrincipalApprovers, "This alert type doesn't accept approvers as recipients"},
	} {
		if !check.allowed && slices.ContainsFunc(rows, func(r Recipient) bool { return r.Type == check.typ }) {
			return errutil.BadRequest("%s", check.msg)
		}
	}
	return nil
}
func (r Recipient) Key() string {
	id := r.ID
	if r.Type == PrincipalEmail {
		id = strings.ToLower(id)
	}
	return string(r.Type) + ":" + id
}
func RestoreRecipients(rows []Recipient) Recipients { return Recipients{rows: slices.Clone(rows)} }
func (r Recipients) Size() int                      { return len(r.rows) }
func (r Recipients) Records() []Recipient           { return append([]Recipient{}, r.rows...) }
func (r Recipients) IDsOf(typ PrincipalType) []string {
	ids := []string{}
	for _, row := range r.rows {
		if row.Type == typ && !slices.Contains(ids, row.ID) {
			ids = append(ids, row.ID)
		}
	}
	return ids
}
