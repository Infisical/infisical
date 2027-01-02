// Package handler serves the access approval policy routes under /api/v1/access-approvals/policies.
package handler

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Telemetry interface {
	Record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any)
}

type Handler struct {
	svc       *service.Service
	telemetry Telemetry
}

func New(svc *service.Service, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, telemetry: telemetry}
}

const (
	maxReviewers        = 100
	maxSecretPathLength = 1024
	secretPathEmptyErr  = "Secret path cannot be empty"
	noApproverErr       = "At least one approver should be provided"
	noEnvironmentErr    = "Must provide either environment or environments"
	tooManyApproversErr = "Cannot have more than 100 approvers"
	tooManyBypassersErr = "Cannot have more than 100 bypassers"
	usernameOrIDErr     = "Must provide either username or id"
	maxPeriodErr        = "Invalid time period format or value. Must be a positive duration (e.g., '1h', '30m', '2d')."
	expirationErr       = "Invalid time period format or value. Must be a positive duration (e.g., '1h', '3d', '72h')."
	expirationMinErr    = "Request expiration time must be at least 1 minute."
	expirationMaxErr    = "Request expiration time cannot exceed 1 year."
	minExpirationMs     = 60 * 1000
	maxExpirationMs     = 365 * 24 * 60 * 60 * 1000
)

var (
	approverTypes     = []string{string(models.ApproverGroup), string(models.ApproverUser)}
	enforcementLevels = []string{string(approvalmodels.EnforcementHard), string(approvalmodels.EnforcementSoft)}
)

type Environment struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
	Slug string    `json:"slug"`
}

type DelegatedApproval struct {
	Type         string `json:"type"`
	ConnectionID string `json:"connectionId"`
}

// Policy is the TS accessApprovalPolicyPubSchema: the secret approval policy row shape plus its environments.
type Policy struct {
	ID                         uuid.UUID          `json:"id"`
	Name                       string             `json:"name"`
	SecretPath                 string             `json:"secretPath"`
	Approvals                  int                `json:"approvals"`
	EnvID                      uuid.UUID          `json:"envId"`
	CreatedAt                  time.Time          `json:"createdAt"`
	UpdatedAt                  time.Time          `json:"updatedAt"`
	EnforcementLevel           string             `json:"enforcementLevel"`
	DeletedAt                  *time.Time         `json:"deletedAt"`
	AllowedSelfApprovals       bool               `json:"allowedSelfApprovals"`
	BypassForMachineIdentities bool               `json:"bypassForMachineIdentities"`
	Environment                Environment        `json:"environment"`
	Environments               []Environment      `json:"environments"`
	ProjectID                  string             `json:"projectId"`
	RequireJustification       bool               `json:"requireJustification"`
	DelegatedApproval          *DelegatedApproval `json:"delegatedApproval"`
}

// Approver carries name only for users, and there it may be null.
type Approver struct {
	Type              string  `json:"type"`
	ID                string  `json:"id"`
	Name              *string `json:"name,omitempty"`
	Sequence          int     `json:"sequence"`
	ApprovalsRequired int     `json:"approvalsRequired"`
}

type Bypasser struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

type NamedBypasser struct {
	Type string  `json:"type"`
	ID   string  `json:"id"`
	Name *string `json:"name,omitempty"`
}

type ListedPolicy struct {
	Policy
	Approvers             []Approver `json:"approvers"`
	Bypassers             []Bypasser `json:"bypassers"`
	MaxTimePeriod         *string    `json:"maxTimePeriod"`
	RequestExpirationTime *string    `json:"requestExpirationTime"`
}

type DetailedPolicy struct {
	Policy
	Approvers             []Approver      `json:"approvers"`
	Bypassers             []NamedBypasser `json:"bypassers"`
	MaxTimePeriod         *string         `json:"maxTimePeriod"`
	RequestExpirationTime *string         `json:"requestExpirationTime"`
}

func toEnvironment(e models.Environment) Environment {
	return Environment{ID: e.ID, Name: e.Name, Slug: e.Slug}
}

func toPolicy(p *models.Policy) Policy {
	rec := p.Record()
	envs := make([]Environment, len(rec.Environments))
	for i, e := range rec.Environments {
		envs[i] = toEnvironment(e)
	}
	out := Policy{ID: rec.ID, Name: rec.Name, SecretPath: rec.SecretPath, Approvals: p.Approvals(), EnvID: p.Environment().ID,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, EnforcementLevel: rec.EnforcementLevel,
		AllowedSelfApprovals: p.Constraints().AllowedSelfApprovals, BypassForMachineIdentities: p.BypassForMachineIdentities(),
		Environment: toEnvironment(p.Environment()), Environments: envs, ProjectID: rec.ProjectID,
		RequireJustification: p.Constraints().RequireJustification}
	if d := p.DelegatedApproval(); d != nil {
		out.DelegatedApproval = &DelegatedApproval{Type: d.Type, ConnectionID: d.ConnectionID}
	}
	return out
}

func approversOf(p *models.Policy) []Approver {
	out := []Approver{}
	for _, step := range p.Record().Steps {
		for _, a := range step.Approvers {
			approver := Approver{Type: string(a.Type), ID: a.ID, Sequence: step.StepNumber, ApprovalsRequired: step.RequiredApprovals}
			if a.Type == models.ApproverUser {
				approver.Name = a.Name
			}
			out = append(out, approver)
		}
	}
	return out
}

func toListed(p *models.Policy) ListedPolicy {
	bypassers := []Bypasser{}
	for _, b := range p.Record().Bypassers {
		bypassers = append(bypassers, Bypasser{Type: string(b.Type), ID: b.ID})
	}
	c := p.Constraints()
	return ListedPolicy{Policy: toPolicy(p), Approvers: approversOf(p), Bypassers: bypassers, MaxTimePeriod: c.MaxTimePeriod,
		RequestExpirationTime: c.RequestExpirationTime}
}

func toDetailed(p *models.Policy) DetailedPolicy {
	bypassers := []NamedBypasser{}
	for _, b := range p.Record().Bypassers {
		bypassers = append(bypassers, NamedBypasser{Type: string(b.Type), ID: b.ID, Name: b.Name})
	}
	c := p.Constraints()
	return DetailedPolicy{Policy: toPolicy(p), Approvers: approversOf(p), Bypassers: bypassers, MaxTimePeriod: c.MaxTimePeriod,
		RequestExpirationTime: c.RequestExpirationTime}
}

type ApproverBody struct {
	Type     string  `json:"type" enum:"group,user"`
	ID       *string `json:"id"`
	Username *string `json:"username"`
	Sequence *int    `json:"sequence"`
}

type BypasserBody struct {
	Type     string  `json:"type" enum:"group,user"`
	ID       *string `json:"id"`
	Username *string `json:"username"`
}

type StepApprovalsBody struct {
	NumberOfApprovals int `json:"numberOfApprovals"`
	StepNumber        int `json:"stepNumber"`
}

type DelegatedApprovalBody struct {
	Type         string `json:"type" validate:"required,oneof=servicenow"`
	ConnectionID string `json:"connectionId" validate:"required,uuid"`
}

// optionalString tells an absent key from an explicit null, which the duration settings treat differently.
type optionalString struct {
	Set   bool
	Value *string
}

func (o *optionalString) UnmarshalJSON(data []byte) error {
	o.Set = true
	if string(data) == "null" {
		return nil
	}
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return err
	}
	o.Value = &s
	return nil
}

type createBody struct {
	ProjectSlug           string                 `json:"projectSlug" validate:"required"`
	Name                  *string                `json:"name"`
	SecretPath            string                 `json:"secretPath"`
	Environment           *string                `json:"environment"`
	Environments          []string               `json:"environments"`
	Approvers             []ApproverBody         `json:"approvers" doc:"Required unless delegatedApproval is set, and must be omitted when it is."`
	Bypassers             []BypasserBody         `json:"bypassers"`
	ApprovalsRequired     []StepApprovalsBody    `json:"approvalsRequired"`
	Approvals             *float64               `json:"approvals"`
	EnforcementLevel      *string                `json:"enforcementLevel" enum:"hard,soft"`
	AllowedSelfApprovals  *bool                  `json:"allowedSelfApprovals" doc:"Defaults to true, or to false when delegatedApproval is set."`
	MaxTimePeriod         optionalString         `json:"maxTimePeriod"`
	RequestExpirationTime optionalString         `json:"requestExpirationTime"`
	RequireJustification  *bool                  `json:"requireJustification" doc:"Refuse access requests that do not include a note explaining why access is needed. Defaults to false."`
	DelegatedApproval     *DelegatedApprovalBody `json:"delegatedApproval" doc:"Hand requests made against this policy to a delegated approval system."`
}

type createReq struct {
	Body createBody
}

type optionalDelegated struct {
	Set   bool
	Value *DelegatedApprovalBody
}

func (o *optionalDelegated) UnmarshalJSON(data []byte) error {
	o.Set = true
	if string(data) == "null" {
		return nil
	}
	o.Value = &DelegatedApprovalBody{}
	return json.Unmarshal(data, o.Value)
}

type updateBody struct {
	Name                  *string             `json:"name"`
	SecretPath            *string             `json:"secretPath"`
	Approvers             []ApproverBody      `json:"approvers" doc:"Required unless the policy is handled by a delegated approval system, and must be omitted when it is."`
	Bypassers             []BypasserBody      `json:"bypassers"`
	Approvals             *float64            `json:"approvals"`
	EnforcementLevel      *string             `json:"enforcementLevel" enum:"hard,soft"`
	AllowedSelfApprovals  *bool               `json:"allowedSelfApprovals" doc:"Defaults to true, or to false when the policy is handled by a delegated approval system."`
	Environments          []string            `json:"environments"`
	ApprovalsRequired     []StepApprovalsBody `json:"approvalsRequired"`
	MaxTimePeriod         optionalString      `json:"maxTimePeriod"`
	RequestExpirationTime optionalString      `json:"requestExpirationTime"`
	RequireJustification  *bool               `json:"requireJustification" doc:"Refuse access requests that do not include a note explaining why access is needed. Leave out to keep the current setting."`
	DelegatedApproval     optionalDelegated   `json:"delegatedApproval" doc:"Hand requests made against this policy to a delegated approval system. Send null to stop using one."`
}

type updateReq struct {
	PolicyID string `path:"policyId"`
	Body     updateBody
}

type policyReq struct {
	PolicyID string `path:"policyId"`
}

type listReq struct {
	ProjectSlug string `query:"projectSlug" validate:"required"`
}

type countReq struct {
	ProjectSlug string `query:"projectSlug" validate:"required"`
	EnvSlug     string `query:"envSlug" validate:"required"`
}

type approvalRes struct {
	Approval Policy `json:"approval"`
}

type listRes struct {
	Approvals []ListedPolicy `json:"approvals"`
}

type detailRes struct {
	Approval DetailedPolicy `json:"approval"`
}

type countRes struct {
	Count int `json:"count"`
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[createReq, approvalRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createAccessApprovalPolicy",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *createReq) error { return validateCreate(&req.Body) }, Handler: h.create,
	})
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listAccessApprovalPolicies",
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Handler: h.list,
	})
	route.Register(r, route.Route[countReq, countRes]{
		Method: http.MethodGet, Path: "/count", OperationID: "getAccessApprovalPolicyCount",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Handler: h.count,
	})
	route.Register(r, route.Route[updateReq, approvalRes]{
		Method: http.MethodPatch, Path: "/{policyId}", OperationID: "updateAccessApprovalPolicy",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *updateReq) error { return validateUpdate(&req.Body) }, Handler: h.update,
	})
	route.Register(r, route.Route[policyReq, approvalRes]{
		Method: http.MethodDelete, Path: "/{policyId}", OperationID: "deleteAccessApprovalPolicy",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken), Handler: h.delete,
	})
	route.Register(r, route.Route[policyReq, detailRes]{
		Method: http.MethodGet, Path: "/{policyId}", OperationID: "getAccessApprovalPolicy",
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth), Handler: h.get,
	})
}

func requestInfo(actor *auth.Identity) map[string]any {
	return map[string]any{"ipAddress": actor.IPAddress, "userAgent": actor.UserAgent, "userAgentType": actor.UserAgentType}
}

func (h *Handler) create(ctx context.Context, req *createReq) (*approvalRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := &req.Body
	in := &service.CreateInput{
		ProjectSlug: strings.TrimSpace(b.ProjectSlug), Name: orDefault(b.Name, ""), SecretPath: trimPath(b.SecretPath),
		Environment: orDefault(b.Environment, ""), Environments: b.Environments, Approvers: toApprovers(b.Approvers),
		Bypassers: toBypassers(b.Bypassers), Approvals: int(orDefault(b.Approvals, 1)), ApprovalsRequired: toStepApprovals(b.ApprovalsRequired),
		EnforcementLevel:     approvalmodels.EnforcementLevel(orDefault(b.EnforcementLevel, string(approvalmodels.EnforcementHard))),
		AllowedSelfApprovals: b.AllowedSelfApprovals, MaxTimePeriod: durationSetting(b.MaxTimePeriod, "permanent"),
		RequestExpirationTime: durationSetting(b.RequestExpirationTime, "never"), RequireJustification: b.RequireJustification,
	}
	if b.Name == nil {
		in.Name = defaultName(b)
	}
	if b.DelegatedApproval != nil {
		in.DelegatedApproval = &models.DelegatedApproval{Type: b.DelegatedApproval.Type, ConnectionID: b.DelegatedApproval.ConnectionID}
	}
	policy, err := h.svc.Create(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	slugs := make([]string, len(policy.Environments()))
	for i, e := range policy.Environments() {
		slugs[i] = e.Slug
	}
	props := requestInfo(actor)
	props["policyId"], props["projectId"], props["environments"] = policy.ID().String(), policy.ProjectID(), slugs
	props["secretPath"], props["approvals"], props["enforcementLevel"] = in.SecretPath, orDefault(b.Approvals, 1), string(in.EnforcementLevel)
	h.telemetry.Record(ctx, actor, telemetrymodels.EventAccessApprovalPolicyCreated, props)
	return &approvalRes{Approval: toPolicy(policy)}, nil
}

func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	policies, err := h.svc.List(ctx, actor, strings.TrimSpace(req.ProjectSlug))
	if err != nil {
		return nil, err
	}
	out := make([]ListedPolicy, len(policies))
	for i, p := range policies {
		out[i] = toListed(p)
	}
	return &listRes{Approvals: out}, nil
}

func (h *Handler) count(ctx context.Context, req *countReq) (*countRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	n, err := h.svc.Count(ctx, actor, req.ProjectSlug, req.EnvSlug)
	if err != nil {
		return nil, err
	}
	return &countRes{Count: n}, nil
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*approvalRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := &req.Body
	level := approvalmodels.EnforcementLevel(orDefault(b.EnforcementLevel, string(approvalmodels.EnforcementHard)))
	in := &service.UpdateInput{
		Name: b.Name, Environments: b.Environments, Approvers: toApprovers(b.Approvers), Bypassers: toBypassers(b.Bypassers),
		ApprovalsRequired: toStepApprovals(b.ApprovalsRequired), EnforcementLevel: &level, AllowedSelfApprovals: b.AllowedSelfApprovals,
		MaxTimePeriodSet: b.MaxTimePeriod.Set, MaxTimePeriod: durationSetting(b.MaxTimePeriod, "permanent"),
		RequestExpirationSet: b.RequestExpirationTime.Set, RequestExpirationTime: durationSetting(b.RequestExpirationTime, "never"),
		RequireJustification: b.RequireJustification, DelegatedApprovalSet: b.DelegatedApproval.Set,
	}
	if b.SecretPath != nil {
		in.SecretPath = trimPath(*b.SecretPath)
	}
	if b.Approvals != nil {
		n := int(*b.Approvals)
		in.Approvals = &n
	}
	if d := b.DelegatedApproval.Value; d != nil {
		in.DelegatedApproval = &models.DelegatedApproval{Type: d.Type, ConnectionID: d.ConnectionID}
	}
	policy, err := h.svc.Update(ctx, actor, req.PolicyID, in)
	if err != nil {
		return nil, err
	}
	h.telemetry.Record(ctx, actor, telemetrymodels.EventAccessApprovalPolicyUpdated, map[string]any{"policyId": req.PolicyID})
	return &approvalRes{Approval: toPolicy(policy)}, nil
}

func (h *Handler) delete(ctx context.Context, req *policyReq) (*approvalRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	policy, err := h.svc.Delete(ctx, actor, req.PolicyID)
	if err != nil {
		return nil, err
	}
	props := requestInfo(actor)
	props["policyId"], props["projectId"] = policy.ID().String(), policy.ProjectID()
	h.telemetry.Record(ctx, actor, telemetrymodels.EventAccessApprovalPolicyDeleted, props)
	return &approvalRes{Approval: toPolicy(policy)}, nil
}

func (h *Handler) get(ctx context.Context, req *policyReq) (*detailRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	policy, err := h.svc.Get(ctx, actor, req.PolicyID)
	if err != nil {
		return nil, err
	}
	return &detailRes{Approval: toDetailed(policy)}, nil
}

func orDefault[T any](v *T, fallback T) T {
	if v == nil {
		return fallback
	}
	return *v
}

func trimPath(p string) string {
	p = strings.TrimSpace(p)
	if len(p) > 1 {
		p = strings.TrimSuffix(p, "/")
	}
	return p
}

// durationSetting maps the TS duration transforms: an empty value or the keyword clears the setting.
func durationSetting(o optionalString, clear string) *string {
	if o.Value == nil {
		return nil
	}
	v := strings.TrimSpace(*o.Value)
	if v == "" || v == clear {
		return nil
	}
	return &v
}

const nanoidAlphabet = "useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict"

// defaultName mirrors `${environment || environments.join("-").substring(0, 250)}-${nanoid(3)}`.
func defaultName(b *createBody) string {
	prefix := orDefault(b.Environment, "")
	if prefix == "" {
		joined := []rune(strings.Join(b.Environments, "-"))
		if len(joined) > 250 {
			joined = joined[:250]
		}
		prefix = string(joined)
	}
	suffix := make([]byte, 3)
	_, _ = rand.Read(suffix)
	for i, c := range suffix {
		suffix[i] = nanoidAlphabet[c&63]
	}
	return prefix + "-" + string(suffix)
}

func toApprovers(list []ApproverBody) []service.ApproverInput {
	out := make([]service.ApproverInput, len(list))
	for i, a := range list {
		out[i] = service.ApproverInput{Type: models.ApproverType(a.Type), ID: orDefault(a.ID, ""), Username: orDefault(a.Username, ""),
			Sequence: orDefault(a.Sequence, 1)}
	}
	return out
}

func toBypassers(list []BypasserBody) []service.ApproverInput {
	out := make([]service.ApproverInput, len(list))
	for i, b := range list {
		out[i] = service.ApproverInput{Type: models.ApproverType(b.Type), ID: orDefault(b.ID, ""), Username: orDefault(b.Username, "")}
	}
	return out
}

func toStepApprovals(list []StepApprovalsBody) []service.StepApprovals {
	out := make([]service.StepApprovals, len(list))
	for i, s := range list {
		out[i] = service.StepApprovals{StepNumber: s.StepNumber, NumberOfApprovals: s.NumberOfApprovals}
	}
	return out
}

// Zod aborts the object on a type, enum or union failure and skips the refinements above it; size and custom
// failures leave it dirty and the refinements still run. fatal reports the first kind.
func approverIssues(list []ApproverBody) (issues []errutil.Issue, fatal bool) {
	for i, a := range list {
		switch a.Type {
		case string(models.ApproverGroup):
			if a.ID == nil {
				issues = append(issues, errutil.Required("string", "approvers", i, "id"))
			}
		case string(models.ApproverUser):
		default:
			issues = append(issues, errutil.InvalidDiscriminator(approverTypes, "approvers", i, "type"))
		}
	}
	fatal = len(issues) > 0
	if len(list) > maxReviewers {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, maxReviewers, tooManyApproversErr, "approvers"))
	}
	if !fatal {
		for _, a := range list {
			if orDefault(a.ID, "") == "" && orDefault(a.Username, "") == "" {
				issues = append(issues, errutil.Custom(usernameOrIDErr, "approvers"))
				break
			}
		}
	}
	return issues, fatal
}

func bypasserIssues(list []BypasserBody) (issues []errutil.Issue, fatal bool) {
	for i, b := range list {
		switch b.Type {
		case string(models.ApproverGroup):
			if b.ID == nil {
				issues = append(issues, errutil.Required("string", "bypassers", i, "id"))
			}
		case string(models.ApproverUser):
		default:
			issues = append(issues, errutil.InvalidDiscriminator(approverTypes, "bypassers", i, "type"))
		}
	}
	fatal = len(issues) > 0
	if len(list) > maxReviewers {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, maxReviewers, tooManyBypassersErr, "bypassers"))
	}
	return issues, fatal
}

func durationIssues(field string, o optionalString, clear string, expiration bool) []errutil.Issue {
	v := durationSetting(o, clear)
	if v == nil {
		return nil
	}
	ms, ok := config.ParseMs(*v)
	switch {
	case !ok || ms <= 0:
		if expiration {
			return []errutil.Issue{errutil.Custom(expirationErr, field)}
		}
		return []errutil.Issue{errutil.Custom(maxPeriodErr, field)}
	case expiration && ms < minExpirationMs:
		return []errutil.Issue{errutil.Custom(expirationMinErr, field)}
	case expiration && ms > maxExpirationMs:
		return []errutil.Issue{errutil.Custom(expirationMaxErr, field)}
	}
	return nil
}

func commonIssues(approvers []ApproverBody, bypassers []BypasserBody, approvals *float64, level *string, maxPeriod, expiration optionalString) (issues []errutil.Issue, fatal bool) {
	issues, approverFatal := approverIssues(approvers)
	more, bypasserFatal := bypasserIssues(bypassers)
	issues = append(issues, more...)
	fatal = approverFatal || bypasserFatal
	if approvals != nil && *approvals < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeNumber, 1, "", "approvals"))
	}
	if level != nil && *level != string(approvalmodels.EnforcementHard) && *level != string(approvalmodels.EnforcementSoft) {
		issues = append(issues, errutil.InvalidEnum(enforcementLevels, *level, "enforcementLevel"))
		fatal = true
	}
	issues = append(issues, durationIssues("maxTimePeriod", maxPeriod, "permanent", false)...)
	return append(issues, durationIssues("requestExpirationTime", expiration, "never", true)...), fatal
}

func secretPathIssues(secretPath string) []errutil.Issue {
	secretPath = strings.TrimSpace(secretPath)
	var issues []errutil.Issue
	if secretPath == "" {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, secretPathEmptyErr, "secretPath"))
	}
	if len([]rune(secretPath)) > maxSecretPathLength {
		issues = append(issues, errutil.TooBig(errutil.SizeString, maxSecretPathLength, "", "secretPath"))
	}
	return issues
}

func validateCreate(b *createBody) error {
	issues := secretPathIssues(b.SecretPath)
	more, fatal := commonIssues(b.Approvers, b.Bypassers, b.Approvals, b.EnforcementLevel, b.MaxTimePeriod, b.RequestExpirationTime)
	issues = append(issues, more...)
	if !fatal {
		if orDefault(b.Environment, "") == "" && b.Environments == nil {
			issues = append(issues, errutil.Custom(noEnvironmentErr))
		}
		if b.DelegatedApproval == nil && len(b.Approvers) == 0 {
			issues = append(issues, errutil.Custom(noApproverErr))
		}
	}
	if len(issues) > 0 {
		return &errutil.ValidationError{Issues: issues}
	}
	return nil
}

func validateUpdate(b *updateBody) error {
	var issues []errutil.Issue
	if b.SecretPath != nil {
		issues = secretPathIssues(*b.SecretPath)
	}
	more, _ := commonIssues(b.Approvers, b.Bypassers, b.Approvals, b.EnforcementLevel, b.MaxTimePeriod, b.RequestExpirationTime)
	issues = append(issues, more...)
	if len(issues) > 0 {
		return &errutil.ValidationError{Issues: issues}
	}
	return nil
}
