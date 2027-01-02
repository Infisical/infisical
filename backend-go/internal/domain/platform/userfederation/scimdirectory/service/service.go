// Package service answers the SCIM 2.0 reads an org's identity provider makes with its SCIM token:
// the org's users and the groups it owns, and the provisioning writes that keep them in step with it.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/store"
	eventmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

// Refusal is an error the router answers in the SCIM error body (RFC 7644 section 3.12), which
// identity providers parse, instead of the house envelope.
type Refusal struct {
	Status   int
	Detail   string
	ScimType string
}

func (r *Refusal) Error() string { return r.Detail }

func invalidFilter(format string, args ...any) error {
	return &Refusal{Status: http.StatusBadRequest, Detail: fmt.Sprintf(format, args...), ScimType: "invalidFilter"}
}

// Org is what SCIM needs to know about the token's org.
type Org struct {
	IsRoot      bool
	ScimEnabled bool
	// UsesOIDC says the org's active SSO method is OIDC, so its SCIM aliases are OIDC aliases.
	UsesOIDC bool
	// RootOrgID is the org itself for a root org.
	RootOrgID uuid.UUID
	// SignsInWithSAMLOrOIDC is false for an org with no active SSO method or only LDAP; SCIM users belong to one of the two.
	SignsInWithSAMLOrOIDC bool
	// AuthEnforced means members must sign in through SSO, which lets the identity provider own their email address.
	AuthEnforced bool
	Name         string
	Slug         string
}

type Organizations interface {
	// FindScimOrg returns nil when the org does not exist.
	FindScimOrg(ctx context.Context, orgID uuid.UUID) (*Org, error)
}

type Events interface {
	RecordEvent(ctx context.Context, orgID uuid.UUID, eventType eventmodels.EventType, payload map[string]any) error
}

type Deps struct {
	Store         store.Store
	Organizations Organizations
	Events        Events
	License       License
	Groups        GroupWriter
	Users         UserWriter
	Provisioner   UserProvisioner
	Seats         Seats
	Mailer        Mailer
	SiteURL       string
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// UserPage is one page of an org's members with the total the filter matches.
type UserPage struct {
	Members      []*models.Member
	TotalResults int
}

// maxLoggedFilter bounds the filter text kept in a scim_events row.
const maxLoggedFilter = 500

func loggedFilter(payload map[string]any, filter string) map[string]any {
	if filter == "" {
		return payload
	}
	if utf8.RuneCountInString(filter) > maxLoggedFilter {
		filter = string([]rune(filter)[:maxLoggedFilter])
	}
	payload["filter"] = filter
	return payload
}

// ListUsers pages the org's members. startIndex is 1-based; 0 reads from the start.
func (s *Service) ListUsers(ctx context.Context, orgID uuid.UUID, startIndex, limit int, filter string) (*UserPage, error) {
	org, err := s.findUserOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if filter != "" {
		if _, err := sqlfilter.ParseScimFilter(filter); err != nil {
			return nil, invalidFilter("The filter '%s' could not be parsed.", filter)
		}
	}

	query := store.MemberQuery{OrgID: orgID, AliasType: aliasTypeOf(org), Filter: filter}
	page := &UserPage{}
	group, groupCtx := errgroup.WithContext(ctx)
	group.Go(func() (err error) {
		page.Members, err = s.deps.Store.ListMembers(groupCtx, query, store.Page{Offset: startIndex - 1, Limit: limit})
		return err
	})
	group.Go(func() (err error) {
		page.TotalResults, err = s.deps.Store.CountMembers(groupCtx, query)
		return err
	})
	if err := group.Wait(); err != nil {
		return nil, err
	}

	event := loggedFilter(map[string]any{"numberOfUsers": len(page.Members)}, filter)
	if err := s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventListUsers, event); err != nil {
		return nil, err
	}
	return page, nil
}

func (s *Service) GetUser(ctx context.Context, orgID uuid.UUID, orgMembershipID string) (*models.Member, error) {
	org, err := s.findUserOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	var member *models.Member
	if id, ok := parseUUIDv4(orgMembershipID); ok {
		if member, err = s.deps.Store.FindMember(ctx, orgID, aliasTypeOf(org), id); err != nil {
			return nil, err
		}
	}
	if member == nil {
		return nil, &Refusal{Status: http.StatusNotFound, Detail: "User not found"}
	}

	email := ""
	if member.Email != nil {
		email = *member.Email
	}
	err = s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventGetUser, map[string]any{
		"username": member.SCIMUserName(), "email": email,
		"firstName": member.FirstName, "lastName": member.LastName, "active": member.IsActive,
	})
	if err != nil {
		return nil, err
	}
	return member, nil
}

// GroupView is a group with its members; Members is nil when the caller excluded them.
type GroupView struct {
	Group   *models.Group
	Members []models.GroupMember
}

type GroupPage struct {
	Groups       []GroupView
	TotalResults int
}

// ListGroups pages the groups the org owns. startIndex is 1-based.
func (s *Service) ListGroups(ctx context.Context, orgID uuid.UUID, startIndex, limit int, filter string, membersExcluded bool) (*GroupPage, error) {
	if err := s.findGroupOrg(ctx, orgID); err != nil {
		return nil, err
	}
	query, matchable, err := groupQueryOf(orgID, filter)
	if err != nil {
		return nil, err
	}
	page := &GroupPage{Groups: []GroupView{}}
	if !matchable {
		return page, nil
	}

	groups, err := s.deps.Store.ListGroups(ctx, query, store.Page{Offset: startIndex - 1, Limit: limit})
	if err != nil {
		return nil, err
	}
	if page.TotalResults, err = s.deps.Store.CountGroups(ctx, query); err != nil {
		return nil, err
	}
	for _, group := range groups {
		view := GroupView{Group: group}
		if !membersExcluded {
			// One group at a time, so a page doesn't take a pool connection per group.
			if view.Members, err = s.deps.Store.ListGroupMembersInOrg(ctx, orgID, group.ID); err != nil {
				return nil, err
			}
		}
		page.Groups = append(page.Groups, view)
	}
	if membersExcluded {
		return page, nil
	}

	event := loggedFilter(map[string]any{"numberOfGroups": len(page.Groups)}, filter)
	if err := s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventListGroups, event); err != nil {
		return nil, err
	}
	return page, nil
}

func (s *Service) GetGroup(ctx context.Context, orgID uuid.UUID, groupID string, membersExcluded bool) (*GroupView, error) {
	if err := s.findGroupOrg(ctx, orgID); err != nil {
		return nil, err
	}
	var group *models.Group
	if id, ok := parseUUIDv4(groupID); ok {
		var err error
		if group, err = s.deps.Store.FindGroup(ctx, orgID, id); err != nil {
			return nil, err
		}
	}
	if group == nil {
		return nil, &Refusal{Status: http.StatusNotFound, Detail: "Group Not Found"}
	}

	view := &GroupView{Group: group}
	event := map[string]any{"groupName": group.Name}
	if !membersExcluded {
		members, err := s.deps.Store.ListGroupOrgMemberships(ctx, orgID, group.ID)
		if err != nil {
			return nil, err
		}
		view.Members = members
		event["numberOfMembers"] = len(members)
	}
	if err := s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventGetGroup, event); err != nil {
		return nil, err
	}
	return view, nil
}

// NotPorted is what every SCIM provisioning write answers until it is ported.
func NotPorted(operation string) error {
	return errutil.NotImplemented("SCIM %s is not available on this backend yet", operation)
}

func aliasTypeOf(org *Org) models.AliasType {
	if org.UsesOIDC {
		return models.AliasOIDC
	}
	return models.AliasSAML
}

func (s *Service) findUserOrg(ctx context.Context, orgID uuid.UUID) (*Org, error) {
	org, err := s.deps.Organizations.FindScimOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if org == nil || !org.IsRoot {
		return nil, &Refusal{Status: http.StatusNotFound, Detail: "Organization not found"}
	}
	return org, assertEnabled(org)
}

func (s *Service) findGroupOrg(ctx context.Context, orgID uuid.UUID) error {
	org, err := s.deps.Organizations.FindScimOrg(ctx, orgID)
	if err != nil {
		return err
	}
	if org == nil {
		return &Refusal{Status: http.StatusNotFound, Detail: "Organization Not Found"}
	}
	return assertEnabled(org)
}

func assertEnabled(org *Org) error {
	if !org.ScimEnabled {
		return &Refusal{Status: http.StatusForbidden, Detail: "SCIM is disabled for the organization"}
	}
	return nil
}

// groupQueryOf reads the one filter groups support: a single eq on displayName or id, which is
// what identity providers send to look a group up before creating it. matchable is false when
// the filter can match no group.
func groupQueryOf(orgID uuid.UUID, filter string) (query store.GroupQuery, matchable bool, err error) {
	query.OrgID = orgID
	if filter == "" {
		return query, true, nil
	}
	parsed, parseErr := sqlfilter.ParseScimFilter(filter)
	if parseErr != nil {
		return query, false, invalidFilter("The filter '%s' could not be parsed.", filter)
	}
	value, isText := parsed.Value.(string)
	attribute := strings.ToLower(parsed.AttrPath)
	if parsed.Op != "eq" || !isText || (attribute != "displayname" && attribute != "id") {
		return query, false, invalidFilter(`The filter '%s' is not supported. Groups can be filtered by 'displayName eq "<name>"' or 'id eq "<id>"'.`, filter)
	}
	if attribute == "displayname" {
		query.Name = &value
		return query, true, nil
	}
	id, ok := parseUUIDv4(value)
	if !ok {
		return query, false, nil
	}
	query.ID = &id
	return query, true, nil
}

// parseUUIDv4 accepts what the TypeScript isUuidV4 does: the canonical 36-character form, version 4.
func parseUUIDv4(text string) (uuid.UUID, bool) {
	if len(text) != 36 {
		return uuid.Nil, false
	}
	id, err := uuid.Parse(text)
	if err != nil || id.Version() != 4 || id.Variant() != uuid.RFC4122 {
		return uuid.Nil, false
	}
	return id, true
}
