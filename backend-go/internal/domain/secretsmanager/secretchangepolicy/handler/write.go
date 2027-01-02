package handler

import (
	"context"
	"crypto/rand"
	"net/http"
	"strings"

	approvalhandler "github.com/infisical/api/internal/domain/platform/approvals/handler"
	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	maxReviewers           = 100
	maxSecretPathLength    = 1024
	secretPathEmptyErr     = "Secret path cannot be empty"
	secretPathDotSegErr    = "Secret path cannot contain '.' or '..' as a folder name"
	noApproverErr          = "At least one approver should be provided"
	tooManyApproversErr    = "Cannot have more than 100 approvers"
	tooManyBypassersErr    = "Cannot have more than 100 bypassers"
	noEnvironmentRefineErr = "At least one environment should be provided"
)

var (
	approverTypes     = []string{string(models.ApproverGroup), string(models.ApproverUser)}
	enforcementLevels = []string{string(approvalmodels.EnforcementHard), string(approvalmodels.EnforcementSoft)}
)

type ReviewerBody struct {
	Type     string  `json:"type" enum:"group,user"`
	ID       *string `json:"id"`
	Username *string `json:"username"`
}

type DelegatedApprovalBody struct {
	Type         string `json:"type" validate:"required,oneof=servicenow"`
	ConnectionID string `json:"connectionId" validate:"required,uuid"`
}

type createBody struct {
	ProjectID                  string                            `json:"projectId" validate:"required"`
	Name                       *string                           `json:"name"`
	Environment                *string                           `json:"environment"`
	Environments               []string                          `json:"environments"`
	SecretPath                 string                            `json:"secretPath"`
	Approvers                  []ReviewerBody                    `json:"approvers"`
	Bypassers                  []ReviewerBody                    `json:"bypassers"`
	Approvals                  *int                              `json:"approvals"`
	EnforcementLevel           *string                           `json:"enforcementLevel" enum:"hard,soft"`
	AllowedSelfApprovals       *bool                             `json:"allowedSelfApprovals"`
	EnforceOnSecretImports     *bool                             `json:"enforceOnSecretImports"`
	BypassForMachineIdentities *bool                             `json:"bypassForMachineIdentities"`
	DelegatedApproval          *DelegatedApprovalBody            `json:"delegatedApproval" doc:"Not supported on secret change policies. Only secret access policies can be handled by a delegated approval system, so sending this returns an error."`
	AutoApproval               *approvalhandler.AutoApprovalBody `json:"autoApproval"`
}

type createReq struct {
	Body createBody
}

// createV1Body is the deprecated alias, which names the project workspaceId and takes no delegated or auto approval.
type createV1Body struct {
	WorkspaceID                string         `json:"workspaceId" validate:"required"`
	Name                       *string        `json:"name"`
	Environment                *string        `json:"environment"`
	Environments               []string       `json:"environments"`
	SecretPath                 string         `json:"secretPath"`
	Approvers                  []ReviewerBody `json:"approvers"`
	Bypassers                  []ReviewerBody `json:"bypassers"`
	Approvals                  *int           `json:"approvals"`
	EnforcementLevel           *string        `json:"enforcementLevel" enum:"hard,soft"`
	AllowedSelfApprovals       *bool          `json:"allowedSelfApprovals"`
	EnforceOnSecretImports     *bool          `json:"enforceOnSecretImports"`
	BypassForMachineIdentities *bool          `json:"bypassForMachineIdentities"`
}

type createV1Req struct {
	Body createV1Body
}

func (b *createV1Body) toCreateBody() *createBody {
	return &createBody{ProjectID: b.WorkspaceID, Name: b.Name, Environment: b.Environment, Environments: b.Environments,
		SecretPath: b.SecretPath, Approvers: b.Approvers, Bypassers: b.Bypassers, Approvals: b.Approvals,
		EnforcementLevel: b.EnforcementLevel, AllowedSelfApprovals: b.AllowedSelfApprovals,
		EnforceOnSecretImports: b.EnforceOnSecretImports, BypassForMachineIdentities: b.BypassForMachineIdentities}
}

type updateBody struct {
	Name                       *string                           `json:"name"`
	Approvers                  []ReviewerBody                    `json:"approvers"`
	Bypassers                  []ReviewerBody                    `json:"bypassers"`
	Approvals                  *int                              `json:"approvals"`
	SecretPath                 *string                           `json:"secretPath"`
	EnforcementLevel           *string                           `json:"enforcementLevel" enum:"hard,soft"`
	AllowedSelfApprovals       *bool                             `json:"allowedSelfApprovals"`
	EnforceOnSecretImports     *bool                             `json:"enforceOnSecretImports"`
	BypassForMachineIdentities *bool                             `json:"bypassForMachineIdentities"`
	Environments               []string                          `json:"environments"`
	DelegatedApproval          *DelegatedApprovalBody            `json:"delegatedApproval" doc:"Not supported on secret change policies. Only secret access policies can be handled by a delegated approval system, so sending this returns an error."`
	AutoApproval               *approvalhandler.AutoApprovalBody `json:"autoApproval"`
}

type updateReq struct {
	SapID string `path:"sapId"`
	Body  updateBody
}

// updateV1Req is the deprecated alias, which takes no delegated or auto approval.
type updateV1Req struct {
	SapID string `path:"sapId"`
	Body  struct {
		Name                       *string        `json:"name"`
		Approvers                  []ReviewerBody `json:"approvers"`
		Bypassers                  []ReviewerBody `json:"bypassers"`
		Approvals                  *int           `json:"approvals"`
		SecretPath                 *string        `json:"secretPath"`
		EnforcementLevel           *string        `json:"enforcementLevel" enum:"hard,soft"`
		AllowedSelfApprovals       *bool          `json:"allowedSelfApprovals"`
		EnforceOnSecretImports     *bool          `json:"enforceOnSecretImports"`
		BypassForMachineIdentities *bool          `json:"bypassForMachineIdentities"`
		Environments               []string       `json:"environments"`
	}
}

func (r *updateV1Req) toUpdateReq() *updateReq {
	b := r.Body
	return &updateReq{SapID: r.SapID, Body: updateBody{Name: b.Name, Approvers: b.Approvers, Bypassers: b.Bypassers,
		Approvals: b.Approvals, SecretPath: b.SecretPath, EnforcementLevel: b.EnforcementLevel,
		AllowedSelfApprovals: b.AllowedSelfApprovals, EnforceOnSecretImports: b.EnforceOnSecretImports,
		BypassForMachineIdentities: b.BypassForMachineIdentities, Environments: b.Environments}}
}

func hasDotPathSegment(secretPath string) bool {
	for segment := range strings.SplitSeq(secretPath, "/") {
		if segment == "." || segment == ".." {
			return true
		}
	}
	return false
}

func secretPathIssues(secretPath string) []errutil.Issue {
	var issues []errutil.Issue
	if len(secretPath) < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, secretPathEmptyErr, "secretPath"))
	}
	if len([]rune(secretPath)) > maxSecretPathLength {
		issues = append(issues, errutil.TooBig(errutil.SizeString, maxSecretPathLength, "", "secretPath"))
	}
	if hasDotPathSegment(secretPath) {
		issues = append(issues, errutil.Custom(secretPathDotSegErr, "secretPath"))
	}
	return issues
}

func reviewerIssues(field string, list []ReviewerBody, required bool, tooMany string) []errutil.Issue {
	var issues []errutil.Issue
	if required && list == nil {
		return []errutil.Issue{errutil.InvalidType("array", "undefined", field)}
	}
	for i, r := range list {
		switch r.Type {
		case string(models.ApproverGroup):
			if r.ID == nil {
				issues = append(issues, errutil.InvalidType("string", "undefined", field, i, "id"))
			}
		case string(models.ApproverUser):
		default:
			issues = append(issues, errutil.InvalidDiscriminator(approverTypes, field, i, "type"))
		}
	}
	if required && len(list) < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeArray, 1, noApproverErr, field))
	}
	if len(list) > maxReviewers {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, maxReviewers, tooMany, field))
	}
	return issues
}

func commonIssues(approvers, bypassers []ReviewerBody, approvals *int, enforcementLevel *string) []errutil.Issue {
	issues := reviewerIssues("approvers", approvers, true, tooManyApproversErr)
	issues = append(issues, reviewerIssues("bypassers", bypassers, false, tooManyBypassersErr)...)
	if approvals != nil && *approvals < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeNumber, 1, "", "approvals"))
	}
	if enforcementLevel != nil && *enforcementLevel != string(approvalmodels.EnforcementHard) && *enforcementLevel != string(approvalmodels.EnforcementSoft) {
		issues = append(issues, errutil.InvalidEnum(enforcementLevels, *enforcementLevel, "enforcementLevel"))
	}
	return issues
}

func validateCreate(b *createBody) error {
	issues := secretPathIssues(b.SecretPath)
	issues = append(issues, commonIssues(b.Approvers, b.Bypassers, b.Approvals, b.EnforcementLevel)...)
	if len(issues) == 0 && (b.Environment == nil || *b.Environment == "") && b.Environments == nil {
		issues = append(issues, errutil.Custom(noEnvironmentRefineErr))
	}
	if len(issues) > 0 {
		return &errutil.ValidationError{Issues: issues}
	}
	return nil
}

func validateUpdate(b *updateBody) error {
	issues := commonIssues(b.Approvers, b.Bypassers, b.Approvals, b.EnforcementLevel)
	if b.SecretPath != nil {
		issues = append(secretPathIssues(strings.TrimSpace(*b.SecretPath)), issues...)
	}
	if len(issues) > 0 {
		return &errutil.ValidationError{Issues: issues}
	}
	return nil
}

func toReviewerInputs(list []ReviewerBody) []service.ApproverInput {
	out := make([]service.ApproverInput, len(list))
	for i, r := range list {
		out[i] = service.ApproverInput{Type: models.ApproverType(r.Type)}
		if r.ID != nil {
			out[i].ID = *r.ID
		}
		if r.Username != nil {
			out[i].Username = *r.Username
		}
	}
	return out
}

func orDefault[T any](v *T, fallback T) T {
	if v == nil {
		return fallback
	}
	return *v
}

const nanoidAlphabet = "useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict"

// defaultName mirrors the TS route's `${environment || environments.join(",")}-${nanoid(3)}`.
func defaultName(b *createBody) string {
	prefix := orDefault(b.Environment, "")
	if prefix == "" {
		prefix = strings.Join(b.Environments, ",")
	}
	suffix := make([]byte, 3)
	_, _ = rand.Read(suffix)
	for i, c := range suffix {
		suffix[i] = nanoidAlphabet[c&63]
	}
	return prefix + "-" + string(suffix)
}

func autoApprovalConfig(b *approvalhandler.AutoApprovalBody) *approvalmodels.AutoApprovalConfig {
	if b == nil {
		return nil
	}
	return b.Config()
}

func toChanged(p *service.WithAutoApproval) *changedRes {
	out := ChangedPolicy{Policy: toPolicy(p.Policy)}
	if p.AutoApproval != nil {
		auto := toAutoApproval(p.AutoApproval)
		out.AutoApproval = &auto
	}
	return &changedRes{Approval: out}
}

func requestInfo(actor *auth.Identity) map[string]any {
	return map[string]any{"ipAddress": actor.IPAddress, "userAgent": actor.UserAgent, "userAgentType": actor.UserAgentType}
}

func (h *Handler) create(ctx context.Context, b *createBody, event telemetrymodels.Event) (*changedRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	name := orDefault(b.Name, "")
	if b.Name == nil {
		name = defaultName(b)
	}
	in := &service.CreateInput{
		ProjectID: b.ProjectID, Name: name, Environment: orDefault(b.Environment, ""), Environments: b.Environments,
		SecretPath: models.CanonicalizePattern(b.SecretPath), Approvers: toReviewerInputs(b.Approvers),
		Bypassers: toReviewerInputs(b.Bypassers), Approvals: orDefault(b.Approvals, 1),
		EnforcementLevel:           approvalmodels.EnforcementLevel(orDefault(b.EnforcementLevel, string(approvalmodels.EnforcementHard))),
		AllowedSelfApprovals:       orDefault(b.AllowedSelfApprovals, true),
		EnforceOnSecretImports:     orDefault(b.EnforceOnSecretImports, false),
		BypassForMachineIdentities: orDefault(b.BypassForMachineIdentities, false),
		DelegatedApproval:          b.DelegatedApproval != nil,
		AutoApproval:               autoApprovalConfig(b.AutoApproval),
	}
	p, err := h.svc.Create(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	if event != "" {
		envs := p.Policy.Environments()
		slugs := make([]string, len(envs))
		for i, e := range envs {
			slugs[i] = e.Slug
		}
		props := requestInfo(actor)
		props["policyId"], props["projectId"], props["environments"] = p.Policy.ID().String(), p.Policy.Record().ProjectID, slugs
		props["secretPath"], props["approvals"], props["enforcementLevel"] = in.SecretPath, in.Approvals, string(in.EnforcementLevel)
		props["enforceOnSecretImports"] = p.Policy.EnforceOnSecretImports()
		h.telemetry.Record(ctx, actor, event, props)
	}
	return toChanged(p), nil
}

func (h *Handler) update(ctx context.Context, req *updateReq, event telemetrymodels.Event) (*changedRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := &req.Body
	in := &service.UpdateInput{
		Name: b.Name, Approvers: toReviewerInputs(b.Approvers), Bypassers: toReviewerInputs(b.Bypassers),
		Approvals: orDefault(b.Approvals, 1), AllowedSelfApprovals: orDefault(b.AllowedSelfApprovals, true),
		EnforceOnSecretImports: b.EnforceOnSecretImports, BypassForMachineIdentities: b.BypassForMachineIdentities,
		Environments: b.Environments, DelegatedApproval: b.DelegatedApproval != nil, AutoApproval: autoApprovalConfig(b.AutoApproval),
	}
	if b.SecretPath != nil {
		if trimmed := strings.TrimSpace(*b.SecretPath); trimmed != "" {
			canonical := models.CanonicalizePattern(trimmed)
			in.SecretPath = &canonical
		}
	}
	if b.EnforcementLevel != nil {
		level := approvalmodels.EnforcementLevel(*b.EnforcementLevel)
		in.EnforcementLevel = &level
	}
	p, err := h.svc.Update(ctx, actor, req.SapID, in)
	if err != nil {
		return nil, err
	}
	if event != "" {
		h.telemetry.Record(ctx, actor, event, map[string]any{"policyId": req.SapID, "enforceOnSecretImports": p.Policy.EnforceOnSecretImports()})
	}
	return toChanged(p), nil
}

func (h *Handler) registerWritesV2(r *route.Router) {
	route.Register(r, route.Route[importsReq, importsRes]{
		Method: http.MethodGet, Path: "/{sapId}/imports", OperationID: "listSecretApprovalPolicyImports", Hidden: true,
		Description: "List the secret imports into folders a secret approval policy governs.",
		RateLimit:   route.ReadLimit, Auth: jwtIdentityOAuth, Handler: h.listImports,
	})
	route.Register(r, route.Route[createReq, changedRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createSecretApprovalPolicy", Description: "Create secret approval policy",
		RateLimit: route.WriteLimit, Auth: jwtIdentity,
		Validate: func(_ context.Context, req *createReq) error { return validateCreate(&req.Body) },
		Handler: func(ctx context.Context, req *createReq) (*changedRes, error) {
			return h.create(ctx, &req.Body, telemetrymodels.EventSecretApprovalPolicyCreated)
		},
	})
	route.Register(r, route.Route[updateReq, changedRes]{
		Method: http.MethodPatch, Path: "/{sapId}", OperationID: "updateSecretApprovalPolicy", Description: "Update secret approval policy",
		RateLimit: route.WriteLimit, Auth: jwtIdentity,
		Validate: func(_ context.Context, req *updateReq) error { return validateUpdate(&req.Body) },
		Handler: func(ctx context.Context, req *updateReq) (*changedRes, error) {
			return h.update(ctx, req, telemetrymodels.EventSecretApprovalPolicyUpdated)
		},
	})
}

func (h *Handler) registerWritesV1(r *route.Router) {
	route.Register(r, route.Route[createV1Req, changedRes]{
		Method: http.MethodPost, Path: "/", Description: "Create secret approval policy", RateLimit: route.WriteLimit, Auth: jwtIdentity,
		Validate: func(_ context.Context, req *createV1Req) error { return validateCreate(req.Body.toCreateBody()) },
		Handler: func(ctx context.Context, req *createV1Req) (*changedRes, error) {
			return h.create(ctx, req.Body.toCreateBody(), "")
		},
	})
	route.Register(r, route.Route[updateV1Req, changedRes]{
		Method: http.MethodPatch, Path: "/{sapId}", Description: "Update secret approval policy", RateLimit: route.WriteLimit, Auth: jwtIdentity,
		Validate: func(_ context.Context, req *updateV1Req) error { return validateUpdate(&req.toUpdateReq().Body) },
		Handler: func(ctx context.Context, req *updateV1Req) (*changedRes, error) {
			return h.update(ctx, req.toUpdateReq(), "")
		},
	})
}

type importsReq struct {
	SapID         string  `path:"sapId" validate:"uuid"`
	IsReplication *string `query:"isReplication" validate:"omitempty,oneof=true false"`
}

type ImportEnvironment struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
}

type PolicyImport struct {
	ID                string            `json:"id"`
	Environment       ImportEnvironment `json:"environment"`
	SecretPath        string            `json:"secretPath"`
	SourceEnvironment ImportEnvironment `json:"sourceEnvironment"`
	SourceSecretPath  string            `json:"sourceSecretPath"`
	IsReplication     bool              `json:"isReplication"`
}

type importsRes struct {
	Imports []PolicyImport `json:"imports"`
}

func (h *Handler) listImports(ctx context.Context, req *importsReq) (*importsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	var isReplication *bool
	if req.IsReplication != nil {
		v := *req.IsReplication == "true"
		isReplication = &v
	}
	found, err := h.svc.ListImports(ctx, actor, req.SapID, isReplication)
	if err != nil {
		return nil, err
	}
	out := make([]PolicyImport, len(found))
	for i, imp := range found {
		out[i] = PolicyImport{ID: imp.ID, Environment: ImportEnvironment{Slug: imp.EnvironmentSlug, Name: imp.EnvironmentName},
			SecretPath: imp.SecretPath, SourceEnvironment: ImportEnvironment{Slug: imp.SourceEnvironmentSlug, Name: imp.SourceEnvironmentName},
			SourceSecretPath: imp.SourceSecretPath, IsReplication: imp.IsReplication}
	}
	return &importsRes{Imports: out}, nil
}
