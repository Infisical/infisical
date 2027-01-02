package service

import (
	"context"
	"net/mail"
	"slices"
	"strings"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type VerifiedDomains interface {
	ListVerifiedDomains(context.Context, string, pgtx.ReadFrom) ([]string, error)
}
type PrincipalScope interface {
	FindPrincipalsInScope(context.Context, models.Scope, []string, []string, pgtx.ReadFrom) (PrincipalMatches, error)
}
type PrincipalMatches struct{ Users, Groups map[string]bool }
type UserDirectory interface {
	ListUsers(context.Context, []string, pgtx.ReadFrom) ([]User, error)
	ListGroupUsers(context.Context, []string, pgtx.ReadFrom) (map[string][]string, error)
}
type ProjectRecipients interface {
	ListProjectUsers(context.Context, models.Scope, bool, bool) (members, admins []string, err error)
	AcceptedOrgUsers(context.Context, string, []User) (map[string]bool, error)
}
type User struct {
	ID, Email, FirstName string
	Ghost, Accepted      bool
}
type Approvers struct{ UserIDs, GroupIDs []string }

func recipientScope(scope models.Scope, policy RecipientPolicy) models.Scope {
	if policy.AtOrgScope {
		scope.ProjectID = nil
	}
	return scope
}
func missingIDs(ids []string, known map[string]bool) []string {
	var out []string
	for _, id := range ids {
		if !known[id] {
			out = append(out, id)
		}
	}
	return out
}
func emailDomain(email string) string {
	_, domain, ok := strings.Cut(email, "@")
	if !ok {
		return ""
	}
	return strings.ToLower(domain)
}
func (s *Service) domains(ctx context.Context, org string, source pgtx.ReadFrom) (map[string]bool, error) {
	if s.deps.Domains == nil {
		return nil, errutil.NotImplemented("Verified email domains are not available")
	}
	domains, err := s.deps.Domains.ListVerifiedDomains(ctx, org, source)
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(domains))
	for _, d := range domains {
		out[strings.ToLower(d)] = true
	}
	return out, nil
}
func (s *Service) validateRecipients(ctx context.Context, scope models.Scope, policy RecipientPolicy, rows []models.Recipient) (models.Recipients, error) {
	scope = recipientScope(scope, policy)
	project := ""
	if scope.ProjectID != nil {
		project = *scope.ProjectID
	}
	validated, err := models.NewRecipients(rows, models.RecipientRules{ProjectID: project, AllowEmailAddresses: policy.AllowEmailAddresses,
		AllowProjectAdmins: policy.AllowProjectAdmins, AllowApprovers: policy.AllowApprovers})
	if err != nil {
		return models.Recipients{}, err
	}
	emails := validated.IDsOf(models.PrincipalEmail)
	if len(emails) > 0 {
		var malformed []string
		for _, email := range emails {
			addr, err := mail.ParseAddress(email)
			if err != nil || addr.Address != email || !strings.Contains(emailDomain(email), ".") {
				malformed = append(malformed, email)
			}
		}
		if len(malformed) > 0 {
			return models.Recipients{}, errutil.BadRequest("Invalid email recipients: %s", strings.Join(malformed, ", "))
		}
		domains, err := s.domains(ctx, scope.OrgID, pgtx.Replica)
		if err != nil {
			return models.Recipients{}, err
		}
		var unverified []string
		for _, email := range emails {
			if !domains[emailDomain(email)] {
				unverified = append(unverified, email)
			}
		}
		if len(unverified) > 0 {
			return models.Recipients{}, errutil.BadRequest("Email recipients must use one of your organization's verified domains (Organization Settings > SSO > Email Domains). Not on a verified domain: %s", strings.Join(unverified, ", "))
		}
	}
	users, groups := validated.IDsOf(models.PrincipalUser), validated.IDsOf(models.PrincipalGroup)
	if len(users)+len(groups) == 0 {
		return validated, nil
	}
	matches, err := s.findNamed(ctx, scope, users, groups, pgtx.Replica, true)
	if err != nil {
		return models.Recipients{}, err
	}
	label := "organization"
	if project != "" {
		label = "project"
	}
	if ids := missingIDs(users, matches.Users); len(ids) > 0 {
		return models.Recipients{}, errutil.BadRequest("Some users are not members of the %s: %s", label, strings.Join(ids, ", "))
	}
	if ids := missingIDs(groups, matches.Groups); len(ids) > 0 {
		return models.Recipients{}, errutil.BadRequest("Some groups are not members of the %s: %s", label, strings.Join(ids, ", "))
	}
	return validated, nil
}
func (s *Service) findNamed(ctx context.Context, scope models.Scope, users, groups []string, source pgtx.ReadFrom, checkAccounts bool) (PrincipalMatches, error) {
	if len(users)+len(groups) == 0 {
		return PrincipalMatches{}, nil
	}
	live, err := s.projectLive(ctx, scope.ProjectID, source)
	if err != nil || !live {
		return PrincipalMatches{}, err
	}
	if checkAccounts && len(users) > 0 {
		accounts, err := s.users(ctx, users, source)
		if err != nil {
			return PrincipalMatches{}, err
		}
		users = slices.DeleteFunc(slices.Clone(users), func(id string) bool { _, ok := accounts[id]; return !ok })
	}
	if s.deps.Principals == nil {
		return PrincipalMatches{}, errutil.NotImplemented("Alert membership lookup is not available")
	}
	return s.deps.Principals.FindPrincipalsInScope(ctx, scope, users, groups, source)
}
func (s *Service) users(ctx context.Context, ids []string, source pgtx.ReadFrom) (map[string]User, error) {
	out := map[string]User{}
	if len(ids) == 0 {
		return out, nil
	}
	if s.deps.Users == nil {
		return nil, errutil.NotImplemented("Alert user lookup is not available")
	}
	rows, err := s.deps.Users.ListUsers(ctx, ids, source)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if !row.Ghost {
			out[row.ID] = row
		}
	}
	return out, nil
}
func (s *Service) groupUsers(ctx context.Context, ids []string) (map[string][]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	if s.deps.Users == nil {
		return nil, errutil.NotImplemented("Alert group members are not available")
	}
	return s.deps.Users.ListGroupUsers(ctx, ids, pgtx.Primary)
}
func appendUnique(ids []string, values ...string) []string {
	for _, id := range values {
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	return ids
}
func (s *Service) ResolveRecipients(ctx context.Context, scope models.Scope, byChannel map[string][]models.Recipient, approvers Approvers) (map[string][]Recipient, error) {
	var all []models.Recipient
	for _, rows := range byChannel {
		all = append(all, rows...)
	}
	rec := models.RestoreRecipients(all)
	groupIDs := rec.IDsOf(models.PrincipalGroup)
	groups, err := s.groupUsers(ctx, groupIDs)
	if err != nil {
		return nil, err
	}
	named := rec.IDsOf(models.PrincipalUser)
	for _, id := range groupIDs {
		named = appendUnique(named, groups[id]...)
	}
	verified := map[string]bool{}
	if len(rec.IDsOf(models.PrincipalEmail)) > 0 {
		verified, err = s.domains(ctx, scope.OrgID, pgtx.Primary)
		if err != nil {
			return nil, err
		}
	}
	var members, admins, approverIDs []string
	if present(scope.ProjectID) {
		project := *scope.ProjectID
		wantApprovers := slices.Contains(rec.IDsOf(models.PrincipalApprovers), project)
		wantMembers := wantApprovers || slices.Contains(rec.IDsOf(models.PrincipalProjectMembers), project)
		wantAdmins := slices.Contains(rec.IDsOf(models.PrincipalProjectAdmins), project)
		if wantMembers || wantAdmins {
			live, err := s.projectLive(ctx, scope.ProjectID, pgtx.Primary)
			if err != nil {
				return nil, err
			}
			if live {
				if s.deps.ProjectRecipients == nil {
					return nil, errutil.NotImplemented("Project alert recipients are not available")
				}
				members, admins, err = s.deps.ProjectRecipients.ListProjectUsers(ctx, scope, wantMembers, wantAdmins)
				if err != nil {
					return nil, err
				}
			}
		}
		if wantApprovers && len(members) > 0 {
			approverIDs = appendUnique(nil, approvers.UserIDs...)
			byGroup, err := s.groupUsers(ctx, approvers.GroupIDs)
			if err != nil {
				return nil, err
			}
			for _, id := range approvers.GroupIDs {
				approverIDs = appendUnique(approverIDs, byGroup[id]...)
			}
			approverIDs = slices.DeleteFunc(approverIDs, func(id string) bool { return !slices.Contains(members, id) })
		}
	}
	wide := appendUnique(slices.Clone(members), admins...)
	users, err := s.users(ctx, appendUnique(slices.Clone(named), wide...), pgtx.Primary)
	if err != nil {
		return nil, err
	}
	named = slices.DeleteFunc(named, func(id string) bool { _, ok := users[id]; return !ok })
	matches, err := s.findNamed(ctx, scope, named, groupIDs, pgtx.Primary, false)
	if err != nil {
		return nil, err
	}
	var candidates []User
	for _, id := range wide {
		if user, ok := users[id]; ok {
			candidates = append(candidates, user)
		}
	}
	var accepted map[string]bool
	if len(candidates) > 0 {
		accepted, err = s.deps.ProjectRecipients.AcceptedOrgUsers(ctx, scope.OrgID, candidates)
		if err != nil {
			return nil, err
		}
	}
	out := make(map[string][]Recipient, len(byChannel))
	for channel, rows := range byChannel {
		ids, emails := resolveRecipientIDs(scope.ProjectID, rows, matches, groups, members, admins, approverIDs, accepted)
		resolved := []Recipient{}
		used := map[string]bool{}
		for _, id := range ids {
			if user := users[id]; user.Email != "" {
				resolved = append(resolved, Recipient{UserID: id, Email: user.Email, FirstName: user.FirstName})
				used[strings.ToLower(user.Email)] = true
			}
		}
		for _, email := range emails {
			if !used[email] && verified[emailDomain(email)] {
				resolved = append(resolved, Recipient{Email: email})
			}
		}
		out[channel] = resolved
	}
	return out, nil
}
func resolveRecipientIDs(project *string, rows []models.Recipient, matches PrincipalMatches, groups map[string][]string, members, admins, approvers []string, accepted map[string]bool) ([]string, []string) {
	var ids, emails []string
	for _, row := range rows {
		switch row.Type {
		case models.PrincipalUser:
			if matches.Users[row.ID] {
				ids = appendUnique(ids, row.ID)
			}
		case models.PrincipalGroup:
			if matches.Groups[row.ID] {
				for _, id := range groups[row.ID] {
					if matches.Users[id] {
						ids = appendUnique(ids, id)
					}
				}
			}
		case models.PrincipalEmail:
			emails = appendUnique(emails, strings.ToLower(row.ID))
		case models.PrincipalProjectMembers, models.PrincipalProjectAdmins, models.PrincipalApprovers:
			if !present(project) || row.ID != *project {
				continue
			}
			pools := map[models.PrincipalType][]string{models.PrincipalProjectMembers: members, models.PrincipalProjectAdmins: admins, models.PrincipalApprovers: approvers}
			for _, id := range pools[row.Type] {
				if accepted[id] {
					ids = appendUnique(ids, id)
				}
			}
		}
	}
	return ids, emails
}
