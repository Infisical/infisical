// Package service is PAM's face on the shared approvals policy of a folder: it edits the folder's approvers,
// break-glass users and auto-approval rules through the approvals service, plus the PAM-only settings that
// decide who is notified about new requests.
// Spec: getApprovalConfiguration, setApprovalConfiguration and getSlackApproverMatches in
// backend/src/ee/services/pam-access-request/pam-access-request-service.ts.
package service

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
	"github.com/infisical/api/internal/domain/pam/approvalconfig/store"
	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type ProductMembership interface {
	VerifyProductMembership(ctx context.Context, actor *auth.Identity, projectID string) error
}

type Folders interface {
	FindFolder(ctx context.Context, id uuid.UUID) (*models.Folder, error)
	UpdateApproverSettings(ctx context.Context, id uuid.UUID, emailApproversOnRequest *bool, slack *models.SlackApprovers) error
}

// FolderPolicies guards who may manage a folder's approval policy and who may be named on it.
type FolderPolicies interface {
	AssertCanManagePolicies(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID) error
	// AssertFolderMembers fails with "Approvers must be members of the folder" or
	// "Break-glass users must be members of the folder".
	AssertFolderMembers(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID, approvers, bypassers []approvalmodels.Approver) error
}

type Approvals interface {
	GetScopeConfiguration(ctx context.Context, actor *auth.Identity, policyType string, scope approvalmodels.PolicyScope, scopeID string) (*approvalservice.ScopeConfiguration, error)
	SetScopeConfiguration(ctx context.Context, actor *auth.Identity, policyType string, scope approvalmodels.PolicyScope, scopeID string, in *approvalservice.SetScopeConfigurationInput) (*string, error)
}

type Integrations interface {
	// ListInOrg returns the organization's integrations among ids; ids of other organizations are left out.
	ListInOrg(ctx context.Context, orgID uuid.UUID, ids []uuid.UUID) ([]models.Integration, error)
}

// SlackLookup asks a Slack workspace about the organization's users through its workflow integration.
type SlackLookup interface {
	// DirectMessageReadiness is "" when the integration is gone.
	DirectMessageReadiness(ctx context.Context, orgID, integrationID uuid.UUID) (string, error)
	FindUserByEmail(ctx context.Context, orgID, integrationID uuid.UUID, email string) (SlackUserLookup, error)
}

type SlackUserLookup struct {
	Found              bool
	IntegrationMissing bool
	Refused            bool
	AuthRejected       bool
}

type ApproverUsers interface {
	GroupUserIDs(ctx context.Context, groupID string) ([]string, error)
	UserEmails(ctx context.Context, userIDs []string) (map[string]string, error)
}

type Deps struct {
	Store        store.Store
	Slack        SlackLookup
	Users        ApproverUsers
	Membership   ProductMembership
	Folders      Folders
	Policies     FolderPolicies
	Approvals    Approvals
	Integrations Integrations
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

var (
	policyType = string(approvalmodels.PolicyTypePamAccess)
	// Folder policies allow access windows from 30 seconds to 7 days.
	folderConstraints = json.RawMessage(`{"accessDuration":{"min":"30s","max":"7d"}}`)
)

type NotificationConfigView struct {
	models.NotificationConfig
	Provider string
	Slug     string
}

type Configuration struct {
	Steps                   []approvalmodels.PolicyStep
	NotificationConfigs     []NotificationConfigView
	BreakGlassUsers         []approvalmodels.Approver
	AutoApproval            *approvalmodels.AutoApprovalConfig
	EmailApproversOnRequest bool
	SlackApprovers          models.SlackApprovers
	SlackIntegrationSlug    *string
}

func (s *Service) folderInProject(ctx context.Context, projectID string, folderID uuid.UUID) (*models.Folder, error) {
	folder, err := s.deps.Folders.FindFolder(ctx, folderID)
	if err != nil {
		return nil, err
	}
	if folder == nil || folder.ProjectID != projectID {
		return nil, errutil.NotFound("Folder not found")
	}
	return folder, nil
}

func (s *Service) integrationsByID(ctx context.Context, orgID uuid.UUID, ids []uuid.UUID) (map[uuid.UUID]models.Integration, error) {
	out := make(map[uuid.UUID]models.Integration, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	found, err := s.deps.Integrations.ListInOrg(ctx, orgID, ids)
	if err != nil {
		return nil, err
	}
	for _, integration := range found {
		out[integration.ID] = integration
	}
	return out, nil
}

// installedSlack returns the organization's installed Slack integration, or the error TS sends when there is none.
func (s *Service) installedSlack(ctx context.Context, orgID, id uuid.UUID) (*models.Integration, error) {
	found, err := s.integrationsByID(ctx, orgID, []uuid.UUID{id})
	if err != nil {
		return nil, err
	}
	integration, ok := found[id]
	if !ok || integration.Provider != models.ProviderSlack || !integration.Installed {
		return nil, errutil.BadRequest("Slack integration not found in your organization")
	}
	return &integration, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID) (*Configuration, error) {
	if err := s.deps.Membership.VerifyProductMembership(ctx, actor, projectID); err != nil {
		return nil, err
	}
	folder, err := s.folderInProject(ctx, projectID, folderID)
	if err != nil {
		return nil, err
	}
	scope, err := s.deps.Approvals.GetScopeConfiguration(ctx, actor, policyType, approvalmodels.PolicyScopePamFolder, folderID.String())
	if err != nil {
		return nil, err
	}
	configs, err := s.deps.Store.ListByFolder(ctx, folderID)
	if err != nil {
		return nil, err
	}
	ids := make([]uuid.UUID, 0, len(configs))
	for _, c := range configs {
		ids = append(ids, c.WorkflowIntegrationID)
	}
	integrations, err := s.integrationsByID(ctx, actor.OrgID, ids)
	if err != nil {
		return nil, err
	}
	out := &Configuration{
		Steps: scope.Steps, BreakGlassUsers: scope.Bypassers, AutoApproval: scope.AutoApproval,
		NotificationConfigs:     []NotificationConfigView{},
		EmailApproversOnRequest: folder.EmailApproversOnRequest,
		SlackApprovers:          models.SlackApprovers{WorkflowIntegrationID: folder.SlackApproversWorkflowIntegrationID, AllowDecisions: folder.SlackApproversAllowDecisions},
	}
	for _, c := range configs {
		if integration, ok := integrations[c.WorkflowIntegrationID]; ok {
			out.NotificationConfigs = append(out.NotificationConfigs, NotificationConfigView{NotificationConfig: c, Provider: integration.Provider, Slug: integration.Slug})
		}
	}
	if id := folder.SlackApproversWorkflowIntegrationID; id != nil {
		found, err := s.integrationsByID(ctx, actor.OrgID, []uuid.UUID{*id})
		if err != nil {
			return nil, err
		}
		if integration, ok := found[*id]; ok && integration.Provider == models.ProviderSlack {
			out.SlackIntegrationSlug = &integration.Slug
		}
	}
	return out, nil
}

type NotificationConfigInput struct {
	WorkflowIntegrationID uuid.UUID
	Channels              []models.NotificationChannel
	Events                []models.NotificationEvent
}

type SetInput struct {
	Steps [][]approvalmodels.Approver
	// NotificationConfigs nil leaves the stored configs alone; configs may only be removed.
	NotificationConfigs *[]NotificationConfigInput
	// BreakGlassUsers nil leaves the stored list alone; empty clears it.
	BreakGlassUsers         *[]approvalmodels.Approver
	AutoApproval            *approvalmodels.AutoApprovalConfig
	EmailApproversOnRequest *bool
	SlackApprovers          *models.SlackApprovers
}

type SetResult struct {
	PolicyID                *string
	StepCount               int
	NotificationConfigCount *int
	BreakGlassUserCount     *int
	AutoApprovalRuleCount   *int
	SlackIntegrationSlug    *string
}

func (s *Service) Set(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID, in *SetInput) (*SetResult, error) {
	if err := s.deps.Membership.VerifyProductMembership(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if err := s.deps.Policies.AssertCanManagePolicies(ctx, actor, projectID, folderID); err != nil {
		return nil, err
	}
	folder, err := s.folderInProject(ctx, projectID, folderID)
	if err != nil {
		return nil, err
	}
	if len(in.Steps) > 1 {
		return nil, errutil.BadRequest("Phase 1 only supports a single approval step")
	}

	var approvers []approvalmodels.Approver
	for _, step := range in.Steps {
		approvers = append(approvers, step...)
	}
	var bypassers []approvalmodels.Approver
	if in.BreakGlassUsers != nil {
		seen := map[approvalmodels.Approver]bool{}
		for _, b := range *in.BreakGlassUsers {
			if !seen[b] {
				seen[b] = true
				bypassers = append(bypassers, b)
			}
		}
	}
	if len(bypassers) > 0 && len(approvers) == 0 {
		hasRules := in.AutoApproval.HasRules()
		if in.AutoApproval == nil {
			stored, err := s.deps.Approvals.GetScopeConfiguration(ctx, actor, policyType, approvalmodels.PolicyScopePamFolder, folderID.String())
			if err != nil {
				return nil, err
			}
			hasRules = stored.AutoApproval.HasRules()
		}
		if !hasRules {
			return nil, errutil.BadRequest("Break-glass users can only be configured on a folder that has approvers or auto-approval rules")
		}
	}

	var slackIntegration *models.Integration
	if in.SlackApprovers != nil && in.SlackApprovers.WorkflowIntegrationID != nil {
		if slackIntegration, err = s.installedSlack(ctx, actor.OrgID, *in.SlackApprovers.WorkflowIntegrationID); err != nil {
			return nil, err
		}
	}
	if err := s.deps.Policies.AssertFolderMembers(ctx, actor, projectID, folderID, approvers, bypassers); err != nil {
		return nil, err
	}

	var removed []uuid.UUID
	if in.NotificationConfigs != nil {
		if removed, err = s.removedNotificationConfigs(ctx, actor, folderID, *in.NotificationConfigs); err != nil {
			return nil, err
		}
	}

	steps := make([]approvalmodels.PolicyStep, 0, len(in.Steps))
	for _, step := range in.Steps {
		steps = append(steps, approvalmodels.PolicyStep{RequiredApprovals: 1, Approvers: step})
	}
	setInput := &approvalservice.SetScopeConfigurationInput{
		Name: "PAM Folder Approval - " + folder.Name, Conditions: json.RawMessage(`[]`), Constraints: folderConstraints,
		Steps: steps, AutoApproval: in.AutoApproval,
	}
	if in.BreakGlassUsers != nil {
		kept := append([]approvalmodels.Approver{}, bypassers...)
		setInput.Bypassers = &kept
	}
	policyID, err := s.deps.Approvals.SetScopeConfiguration(ctx, actor, policyType, approvalmodels.PolicyScopePamFolder, folderID.String(), setInput)
	if err != nil {
		return nil, err
	}

	if len(removed) > 0 {
		if err := s.deps.Store.DeleteByIDs(ctx, removed); err != nil {
			return nil, err
		}
	}
	if in.EmailApproversOnRequest != nil || in.SlackApprovers != nil {
		var slack *models.SlackApprovers
		if in.SlackApprovers != nil {
			normalized := models.NewSlackApprovers(in.SlackApprovers.WorkflowIntegrationID, in.SlackApprovers.AllowDecisions)
			slack = &normalized
		}
		if err := s.deps.Folders.UpdateApproverSettings(ctx, folderID, in.EmailApproversOnRequest, slack); err != nil {
			return nil, err
		}
	}

	result := &SetResult{PolicyID: policyID, StepCount: len(in.Steps)}
	if in.NotificationConfigs != nil {
		n := len(*in.NotificationConfigs)
		result.NotificationConfigCount = &n
	}
	if in.BreakGlassUsers != nil {
		n := len(bypassers)
		result.BreakGlassUserCount = &n
	}
	if in.AutoApproval != nil {
		n := len(in.AutoApproval.Rules)
		result.AutoApprovalRuleCount = &n
	}
	if slackIntegration != nil {
		result.SlackIntegrationSlug = &slackIntegration.Slug
	}
	return result, nil
}

// removedNotificationConfigs checks every config sent back matches a stored one and returns the stored configs
// that were left out.
func (s *Service) removedNotificationConfigs(ctx context.Context, actor *auth.Identity, folderID uuid.UUID, sent []NotificationConfigInput) ([]uuid.UUID, error) {
	ids := make([]uuid.UUID, 0, len(sent))
	for _, c := range sent {
		ids = append(ids, c.WorkflowIntegrationID)
	}
	integrations, err := s.integrationsByID(ctx, actor.OrgID, ids)
	if err != nil {
		return nil, err
	}
	for _, c := range sent {
		integration, ok := integrations[c.WorkflowIntegrationID]
		if !ok {
			return nil, errutil.BadRequest("Workflow integration not found in your organization")
		}
		if integration.Provider != models.ProviderSlack {
			return nil, errutil.BadRequest("Only Slack workflow integrations are supported for PAM notifications")
		}
	}
	unmatched, err := s.deps.Store.ListByFolder(ctx, folderID)
	if err != nil {
		return nil, err
	}
	for _, c := range sent {
		i := -1
		for j, stored := range unmatched {
			if stored.Matches(c.WorkflowIntegrationID, c.Channels, c.Events) {
				i = j
				break
			}
		}
		if i < 0 {
			return nil, errutil.BadRequest("Slack notifications on PAM folders can no longer be added or edited, only removed. Create an alert on the folder instead.")
		}
		unmatched = append(unmatched[:i], unmatched[i+1:]...)
	}
	removed := make([]uuid.UUID, 0, len(unmatched))
	for _, stored := range unmatched {
		removed = append(removed, stored.ID)
	}
	return removed, nil
}

const (
	slackReady          = "ready"
	slackNeedsReconnect = "needs-reconnect"
	// users.lookupByEmail is rate limited per workspace, so a large group is only partly checked.
	maxSlackMatchLookups = 50
)

type ApproverMatch struct {
	Approver approvalmodels.Approver
	Matched  int
	Total    int
	Checked  bool
}

type SlackMatches struct {
	Readiness string
	Approvers []ApproverMatch
}

func unmatched(readiness string, approvers []approvalmodels.Approver) *SlackMatches {
	out := &SlackMatches{Readiness: readiness, Approvers: make([]ApproverMatch, 0, len(approvers))}
	for _, a := range approvers {
		out.Approvers = append(out.Approvers, ApproverMatch{Approver: a})
	}
	return out
}

// SlackApproverMatches counts, per approver, the users Slack has an account for, so an admin can see who would
// get approval DMs.
func (s *Service) SlackApproverMatches(ctx context.Context, actor *auth.Identity, projectID string, folderID, integrationID uuid.UUID, approvers []approvalmodels.Approver) (*SlackMatches, error) {
	if err := s.deps.Membership.VerifyProductMembership(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if err := s.deps.Policies.AssertCanManagePolicies(ctx, actor, projectID, folderID); err != nil {
		return nil, err
	}
	if _, err := s.folderInProject(ctx, projectID, folderID); err != nil {
		return nil, err
	}
	// Only folder members can be approvers, which also keeps lookups inside this organization.
	if err := s.deps.Policies.AssertFolderMembers(ctx, actor, projectID, folderID, approvers, nil); err != nil {
		return nil, err
	}
	if _, err := s.installedSlack(ctx, actor.OrgID, integrationID); err != nil {
		return nil, err
	}
	readiness, err := s.deps.Slack.DirectMessageReadiness(ctx, actor.OrgID, integrationID)
	if err != nil {
		return nil, err
	}
	if readiness != slackReady {
		if readiness == "" {
			readiness = slackNeedsReconnect
		}
		return unmatched(readiness, approvers), nil
	}

	userIDsByApprover := make([][]string, len(approvers))
	var allUserIDs []string
	seen := map[string]bool{}
	for i, a := range approvers {
		ids := []string{a.ID}
		if a.IsGroup() {
			if ids, err = s.deps.Users.GroupUserIDs(ctx, a.ID); err != nil {
				return nil, err
			}
		}
		userIDsByApprover[i] = ids
		for _, id := range ids {
			if !seen[id] {
				seen[id] = true
				allUserIDs = append(allUserIDs, id)
			}
		}
	}
	emails := map[string]string{}
	if len(allUserIDs) > 0 {
		if emails, err = s.deps.Users.UserEmails(ctx, allUserIDs); err != nil {
			return nil, err
		}
	}

	hasSlackUser := map[string]bool{}
	for _, userID := range allUserIDs[:min(len(allUserIDs), maxSlackMatchLookups)] {
		email := emails[userID]
		if email == "" {
			hasSlackUser[userID] = false
			continue
		}
		found, err := s.deps.Slack.FindUserByEmail(ctx, actor.OrgID, integrationID, email)
		if err != nil {
			return nil, err
		}
		if found.IntegrationMissing || (found.Refused && found.AuthRejected) {
			return unmatched(slackNeedsReconnect, approvers), nil
		}
		if found.Refused {
			break
		}
		hasSlackUser[userID] = found.Found
	}

	out := &SlackMatches{Readiness: slackReady, Approvers: make([]ApproverMatch, 0, len(approvers))}
	for i, a := range approvers {
		match := ApproverMatch{Approver: a, Total: len(userIDsByApprover[i])}
		checked := 0
		for _, id := range userIDsByApprover[i] {
			found, ok := hasSlackUser[id]
			if ok {
				checked++
			}
			if found {
				match.Matched++
			}
		}
		match.Checked = checked == match.Total
		out.Approvers = append(out.Approvers, match)
	}
	return out, nil
}
