package service

import (
	"context"
	"time"

	policymodels "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/store"
	"github.com/infisical/api/internal/platform/auth"
)

type User struct {
	UserID    string
	Email     *string
	FirstName *string
	LastName  *string
	Username  string
}

type Approver struct {
	UserID                string
	Sequence              int
	ApprovalsRequired     int
	Email                 *string
	Username              string
	IsOrgMembershipActive bool
}

type Reviewer struct {
	UserID                string
	Status                string
	IsOrgMembershipActive bool
}

type ItemPolicy struct {
	ID                    *string
	Name                  string
	Approvals             int
	SecretPath            string
	EnforcementLevel      string
	AllowedSelfApprovals  bool
	EnvID                 string
	DeletedAt             *time.Time
	MaxTimePeriod         *string
	RequestExpirationTime *string
	RequireJustification  bool
	Approvers             []Approver
	Bypassers             []string
	DelegatedType         *string
}

// Item is a request as the legacy list route shows it.
type Item struct {
	models.Legacy
	EnvironmentName string
	Policy          ItemPolicy
	Privilege       *models.Privilege
	RequestedBy     User
	ApprovedBy      *User
	RevokedBy       *User
	Reviewers       []Reviewer
	Delegated       *DelegatedStatus
}

func (i *Item) isPending(now time.Time) bool {
	if i.Policy.DeletedAt != nil || i.Status != models.StatusPending || models.IsExpired(i.ExpiresAt, now) {
		return false
	}
	for _, r := range i.Reviewers {
		if models.IsRejectedDecision(r.Status) {
			return false
		}
	}
	return true
}

type ListInput struct {
	ProjectSlug  string
	AuthorUserID *string
	EnvSlug      *string
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, in *ListInput) ([]Item, error) {
	project, checker, err := s.projectBySlug(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	actorID := actor.ActorID.String()
	requesterID := in.AuthorUserID
	if !checker.CanReadApprovalRequests() {
		if in.AuthorUserID != nil && *in.AuthorUserID != actorID {
			return []Item{}, nil
		}
		requesterID = &actorID
	}
	return s.listItems(ctx, store.Filter{ProjectID: project.ID, RequesterID: requesterID, EnvSlug: in.EnvSlug})
}

type Count struct {
	PendingCount   int
	FinalizedCount int
}

func (s *Service) Count(ctx context.Context, actor *auth.Identity, projectSlug string, policyID *string) (*Count, error) {
	project, checker, err := s.projectBySlug(ctx, actor, projectSlug)
	if err != nil {
		return nil, err
	}
	filter := store.Filter{ProjectID: project.ID, PolicyID: policyID}
	if !checker.CanReadApprovalRequests() {
		actorID := actor.ActorID.String()
		filter.RequesterID = &actorID
	}
	items, err := s.listItems(ctx, filter)
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	pending := 0
	for i := range items {
		if items[i].isPending(now) {
			pending++
		}
	}
	return &Count{PendingCount: pending, FinalizedCount: len(items) - pending}, nil
}

// related is everything a page of requests refers to, loaded once for the page.
type related struct {
	policies     map[string]*policymodels.Policy
	grants       map[string]*models.Grant
	privileges   map[string]*models.Privilege
	approvals    map[string][]models.Approval
	groupMembers map[string][]string
	users        map[string]models.User
	active       map[string]bool
	delegated    map[string]*DelegatedStatus
	environments map[string]Environment
}

func (s *Service) listItems(ctx context.Context, filter store.Filter) ([]Item, error) {
	requests, err := s.deps.Store.Find(ctx, filter)
	if err != nil || len(requests) == 0 {
		return []Item{}, err
	}
	rel, err := s.loadRelated(ctx, filter.ProjectID, requests)
	if err != nil {
		return nil, err
	}
	items := make([]Item, 0, len(requests))
	for _, request := range requests {
		if item, ok := rel.compose(request); ok {
			items = append(items, item)
		}
	}
	return items, nil
}

func (s *Service) loadRelated(ctx context.Context, projectID string, requests []*models.Request) (*related, error) {
	rel := &related{policies: map[string]*policymodels.Policy{}, grants: map[string]*models.Grant{}, privileges: map[string]*models.Privilege{},
		approvals: map[string][]models.Approval{}, groupMembers: map[string][]string{}, users: map[string]models.User{},
		active: map[string]bool{}, delegated: map[string]*DelegatedStatus{}, environments: map[string]Environment{}}
	requestIDs := make([]string, 0, len(requests))
	for _, r := range requests {
		requestIDs = append(requestIDs, r.ID)
	}
	policies, err := s.deps.Policies.FindForProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	var groupIDs []string
	for _, p := range policies {
		rel.policies[p.ID().String()] = p
		rec := p.Record()
		for _, step := range rec.Steps {
			groupIDs = appendGroupIDs(groupIDs, step.Approvers)
		}
		groupIDs = appendGroupIDs(groupIDs, rec.Bypassers)
	}
	grants, err := s.deps.Store.GrantsByRequestIDs(ctx, requestIDs)
	if err != nil {
		return nil, err
	}
	var grantIDs []string
	for i := range grants {
		g := &grants[i]
		if g.RequestID != nil && rel.grants[*g.RequestID] == nil {
			rel.grants[*g.RequestID] = g
		}
		grantIDs = append(grantIDs, g.ID)
	}
	privileges, err := s.deps.Store.PrivilegesByGrantIDs(ctx, grantIDs)
	if err != nil {
		return nil, err
	}
	for i := range privileges {
		rel.privileges[privileges[i].GrantID] = &privileges[i]
	}
	approvals, err := s.deps.Store.ApprovalsByRequestIDs(ctx, requestIDs)
	if err != nil {
		return nil, err
	}
	for _, a := range approvals {
		rel.approvals[a.RequestID] = append(rel.approvals[a.RequestID], a)
	}
	members, err := s.deps.Store.GroupMembers(ctx, groupIDs)
	if err != nil {
		return nil, err
	}
	for _, m := range members {
		rel.groupMembers[m.GroupID] = append(rel.groupMembers[m.GroupID], m.UserID)
	}
	delegated, err := s.deps.Delegated.ListRequests(ctx, requestIDs)
	if err != nil {
		return nil, err
	}
	for i := range delegated {
		rel.delegated[delegated[i].RequestID] = &delegated[i]
	}

	userIDs := collectUserIDs(requests, grants, approvals, policies, members)
	users, err := s.deps.Store.UsersByIDs(ctx, userIDs)
	if err != nil {
		return nil, err
	}
	for _, u := range users {
		rel.users[u.ID] = u
	}
	memberships, err := s.deps.Store.OrgMemberships(ctx, requests[0].OrganizationID, userIDs)
	if err != nil {
		return nil, err
	}
	for _, m := range memberships {
		rel.active[m.UserID] = m.IsActive
	}

	for _, r := range requests {
		if r.PolicyID == nil || rel.policies[*r.PolicyID] == nil {
			envs, err := s.deps.Environments.ListForProject(ctx, projectID)
			if err != nil {
				return nil, err
			}
			for _, e := range envs {
				rel.environments[e.Slug] = e
			}
			break
		}
	}
	return rel, nil
}

func appendGroupIDs(ids []string, subjects []policymodels.Approver) []string {
	for _, a := range subjects {
		if a.Type == policymodels.ApproverGroup && a.ID != "" {
			ids = append(ids, a.ID)
		}
	}
	return ids
}

func collectUserIDs(requests []*models.Request, grants []models.Grant, approvals []models.Approval, policies []*policymodels.Policy, members []models.GroupMember) []string {
	seen := map[string]bool{}
	var ids []string
	add := func(id *string) {
		if id != nil && *id != "" && !seen[*id] {
			seen[*id] = true
			ids = append(ids, *id)
		}
	}
	for _, r := range requests {
		add(r.RequesterID)
	}
	for _, g := range grants {
		add(g.RevokedByUserID)
	}
	for _, a := range approvals {
		add(&a.ApproverUserID)
	}
	for _, p := range policies {
		for _, step := range p.Record().Steps {
			for _, a := range step.Approvers {
				if a.Type != policymodels.ApproverGroup {
					add(&a.ID)
				}
			}
		}
	}
	for _, m := range members {
		add(&m.UserID)
	}
	return ids
}

func (rel *related) expand(subject policymodels.Approver) []string {
	if subject.ID == "" {
		return nil
	}
	if subject.Type == policymodels.ApproverGroup {
		return rel.groupMembers[subject.ID]
	}
	return []string{subject.ID}
}

func (rel *related) user(id *string) *User {
	if id == nil || *id == "" {
		return nil
	}
	u := rel.users[*id]
	return &User{UserID: *id, Email: u.Email, FirstName: u.FirstName, LastName: u.LastName, Username: u.Username}
}

// compose ports composeSecretAccessRequestRows and toSecretAccessRequestListItem; ok is false for a request the
// list skips (its requester or payload is gone, or it names no environment the project still has).
func (rel *related) compose(request *models.Request) (Item, bool) {
	data := models.ParseData(request.RequestData)
	requester := rel.user(request.RequesterID)
	if requester == nil || data == nil {
		return Item{}, false
	}
	grant := rel.grants[request.ID]
	row := *request
	row.Grant, row.PrivilegeID = grant, nil
	var privilege *models.Privilege
	if grant != nil {
		if privilege = rel.privileges[grant.ID]; privilege != nil {
			row.PrivilegeID = &privilege.ID
		}
	}
	approvals := rel.approvals[request.ID]
	var approvedByID *string
	reviewers := make([]Reviewer, 0, len(approvals))
	for _, a := range approvals {
		if models.IsApprovedDecision(a.Decision) {
			approvedByID = &a.ApproverUserID
		}
		reviewers = append(reviewers, Reviewer{UserID: a.ApproverUserID, Status: a.Decision, IsOrgMembershipActive: rel.active[a.ApproverUserID]})
	}
	legacy, _ := row.ToLegacy(approvedByID)
	requested := models.ReadRequestedScope(data.Permissions)

	item := Item{Legacy: legacy, RequestedBy: *requester, ApprovedBy: rel.user(approvedByID), Reviewers: reviewers,
		Delegated: rel.delegated[request.ID]}
	if grant != nil {
		item.RevokedBy = rel.user(grant.RevokedByUserID)
	}
	var environmentSlug string
	if policy := rel.policyOf(request); policy != nil {
		environmentSlug = policy.Environment().Slug
		item.Policy = rel.itemPolicy(policy)
	} else {
		if requested == nil {
			return Item{}, false
		}
		env, ok := rel.environments[requested.EnvSlug]
		if !ok {
			return Item{}, false
		}
		environmentSlug = env.Slug
		deletedAt := request.UpdatedAt
		item.Policy = ItemPolicy{SecretPath: requested.SecretPath, EnforcementLevel: "hard", EnvID: env.ID, DeletedAt: &deletedAt,
			Approvers: []Approver{}, Bypassers: []string{}}
		if request.IsCancelled() {
			item.Status = models.StatusPending
		}
	}
	item.EnvironmentName = environmentSlug
	if requested != nil {
		item.EnvironmentName = requested.EnvSlug
	}
	if item.PrivilegeID != nil {
		item.Privilege = privilege
	}
	return item, true
}

func (rel *related) policyOf(request *models.Request) *policymodels.Policy {
	if request.PolicyID == nil {
		return nil
	}
	return rel.policies[*request.PolicyID]
}

func (rel *related) itemPolicy(p *policymodels.Policy) ItemPolicy {
	rec := p.Record()
	constraints := p.Constraints()
	id := p.ID().String()
	out := ItemPolicy{ID: &id, Name: p.Name(), Approvals: p.Approvals(), SecretPath: p.SecretPath(), EnforcementLevel: p.EnforcementLevel(),
		AllowedSelfApprovals: constraints.AllowedSelfApprovals, EnvID: p.Environment().ID.String(), MaxTimePeriod: constraints.MaxTimePeriod,
		RequestExpirationTime: constraints.RequestExpirationTime, RequireJustification: constraints.RequireJustification,
		Approvers: []Approver{}, Bypassers: []string{}}
	for _, step := range rec.Steps {
		for _, a := range step.Approvers {
			for _, userID := range rel.expand(a) {
				u := rel.users[userID]
				out.Approvers = append(out.Approvers, Approver{UserID: userID, Sequence: step.StepNumber, ApprovalsRequired: step.RequiredApprovals,
					Email: u.Email, Username: u.Username, IsOrgMembershipActive: rel.active[userID]})
			}
		}
	}
	for _, b := range rec.Bypassers {
		out.Bypassers = append(out.Bypassers, rel.expand(b)...)
	}
	if d := p.DelegatedApproval(); d != nil {
		out.DelegatedType = &d.Type
	}
	return out
}
