package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/netip"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

const (
	maxJustificationLength = 2048
	maxSigningCommandLen   = 32767
	windowDurationMessage  = "Window duration must be between 1 minute and 30 days"
)

var sha256HexRE = regexp.MustCompile(`^[a-fA-F0-9]{64}$`)

type scopeField struct {
	max      int
	sha256   string
	ip       bool
	assignTo func(*models.SigningScope, *string)
}

var scopeFields = map[string]scopeField{
	"command":            {max: maxSigningCommandLen, assignTo: func(s *models.SigningScope, v *string) { s.Command = v }},
	"signingApplication": {max: 256, assignTo: func(s *models.SigningScope, v *string) { s.SigningApplication = v }},
	"signingApplicationHash": {max: 64, sha256: "Signing application checksum must be a 64-character SHA-256 hex string",
		assignTo: func(s *models.SigningScope, v *string) { s.SigningApplicationHash = v }},
	"hostname":   {max: 256, assignTo: func(s *models.SigningScope, v *string) { s.Hostname = v }},
	"osUsername": {max: 256, assignTo: func(s *models.SigningScope, v *string) { s.OsUsername = v }},
	"ipAddress":  {max: 45, ip: true, assignTo: func(s *models.SigningScope, v *string) { s.IPAddress = v }},
	"dataHash": {max: 64, sha256: "Data hash must be a 64-character SHA-256 hex string",
		assignTo: func(s *models.SigningScope, v *string) { s.DataHash = v }},
}

func utf16Len(s string) int { return len(utf16.Encode([]rune(s))) }

// parseScope reads a strict scope object. allowIPNull accepts an explicit null address, which a requested scope
// uses to leave signing unrestricted by address.
func parseScope(raw json.RawMessage, allowIPNull bool) (*models.RequestedScope, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil //nolint:nilnil // an absent scope is not an error
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, errutil.Invalid("Expected object, received "+jsonKind(raw), "scope")
	}
	var unknown []string
	for key := range fields {
		if _, ok := scopeFields[key]; !ok {
			unknown = append(unknown, "'"+key+"'")
		}
	}
	if len(unknown) > 0 {
		sort.Strings(unknown)
		return nil, errutil.Invalid("Unrecognized key(s) in object: "+strings.Join(unknown, ", "), "scope")
	}
	scope := &models.RequestedScope{}
	for key, value := range fields {
		field := scopeFields[key]
		if string(value) == "null" {
			if field.ip && allowIPNull {
				scope.IPAddressCleared = true
				continue
			}
			return nil, errutil.Invalid("Expected string, received null", "scope", key)
		}
		var text string
		if err := json.Unmarshal(value, &text); err != nil {
			return nil, errutil.Invalid("Expected string, received "+jsonKind(value), "scope", key)
		}
		text = strings.TrimSpace(text)
		if utf16Len(text) > field.max {
			return nil, errutil.Invalid("String must contain at most "+strconv.Itoa(field.max)+" character(s)", "scope", key)
		}
		if text == "" {
			continue
		}
		if field.sha256 != "" && !sha256HexRE.MatchString(text) {
			return nil, errutil.Invalid(field.sha256, "scope", key)
		}
		if _, err := netip.ParseAddr(text); field.ip && err != nil {
			return nil, errutil.Invalid("Must be a valid IP address", "scope", key)
		}
		field.assignTo(&scope.SigningScope, &text)
	}
	return scope, nil
}

func validateJustification(value *string) error {
	text := strings.TrimSpace(*value)
	*value = text
	switch {
	case text == "":
		return errutil.Invalid("String must contain at least 1 character(s)", "justification")
	case utf16Len(text) > maxJustificationLength:
		return errutil.Invalid("String must contain at most 2048 character(s)", "justification")
	case validate.ContainsLogUnsafeCharactersMultiline(text):
		return errutil.Invalid("Value cannot contain control, escape, bidirectional or zero-width characters", "justification")
	}
	return nil
}

func validateWindow(value *string) error {
	if value == nil {
		return nil
	}
	d, ok := models.ParseSigningWindow(*value)
	if !ok || d < 60 || d > 2592000 {
		return errutil.Invalid(windowDurationMessage, "requestedWindowDuration")
	}
	return nil
}

type signingLimitsBody struct {
	Justification           string          `json:"justification" doc:"Why signing access is needed."`
	RequestedSignings       *int            `json:"requestedSignings" validate:"omitempty,min=1"`
	RequestedWindowDuration *string         `json:"requestedWindowDuration" doc:"How long the approval stays usable once it is granted, for example '4h'. The window starts when the request is approved."`
	Scope                   json.RawMessage `json:"scope" doc:"Optional parameters to scope this approval to. See the signing request documentation."`
}

func (b *signingLimitsBody) validate() error {
	if err := validateJustification(&b.Justification); err != nil {
		return err
	}
	return validateWindow(b.RequestedWindowDuration)
}

func (b *signingLimitsBody) limits() models.SigningLimits {
	return models.SigningLimits{Signings: b.RequestedSignings, Window: b.RequestedWindowDuration}
}

type requestToSignReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	Body     signingLimitsBody
}

type preApproveReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	Body     struct {
		signingLimitsBody
		GranteeUserID     *string `json:"granteeUserId" validate:"omitempty,uuid"`
		GranteeIdentityID *string `json:"granteeIdentityId" validate:"omitempty,uuid"`
	}
}

type preApproveRes struct {
	Request json.RawMessage `json:"request"`
	Grant   json.RawMessage `json:"grant"`
}

type policyStepBody struct {
	StepNumber        int      `json:"stepNumber" validate:"min=1"`
	Name              *string  `json:"name" validate:"omitempty,max=64"`
	RequiredApprovals int      `json:"requiredApprovals" validate:"min=1"`
	ApproverUserIDs   []string `json:"approverUserIds" validate:"max=100,dive,uuid"`
	ApproverGroupIDs  []string `json:"approverGroupIds" validate:"max=100,dive,uuid"`
}

type updatePolicyReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	Body     struct {
		Steps       []policyStepBody `json:"steps" validate:"required,max=10,dive"`
		Constraints *struct {
			MaxSignings       *int    `json:"maxSignings" validate:"omitempty,min=1"`
			MaxWindowDuration *string `json:"maxWindowDuration"`
		} `json:"constraints"`
	}
}

func parseUUIDs(ids []string) []uuid.UUID {
	out := make([]uuid.UUID, 0, len(ids))
	for _, id := range ids {
		out = append(out, uuid.MustParse(id))
	}
	return out
}

func optionalUUID(id *string) *uuid.UUID {
	if id == nil {
		return nil
	}
	parsed := uuid.MustParse(*id)
	return &parsed
}

func (h *Handler) registerSigningRequests(r *route.Router) {
	route.Register(r, route.Route[updatePolicyReq, approvalPolicyRes]{
		Method: http.MethodPut, Path: "/{signerId}/approval-policy",
		OperationID: "updateSignerApprovalPolicy", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Description: "Replace the signer's approval policy (steps, approvers, limits)",
		Validate: func(_ context.Context, req *updatePolicyReq) error {
			c := req.Body.Constraints
			if len(req.Body.Steps) > 0 && (c == nil || ((c.MaxSignings == nil || *c.MaxSignings == 0) && (c.MaxWindowDuration == nil || *c.MaxWindowDuration == ""))) {
				return errutil.Invalid("Approval policy must define at least one of maxSignings or maxWindowDuration when steps are configured.", "constraints")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *updatePolicyReq) (*approvalPolicyRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			change := &models.PolicyChange{}
			if c := req.Body.Constraints; c != nil {
				change.MaxSignings, change.MaxWindowDuration = c.MaxSignings, c.MaxWindowDuration
			}
			for _, step := range req.Body.Steps {
				change.Steps = append(change.Steps, models.PolicyStepInput{
					StepNumber: step.StepNumber, Name: step.Name, RequiredApprovals: step.RequiredApprovals,
					ApproverUserIDs: parseUUIDs(step.ApproverUserIDs), ApproverGroupIDs: parseUUIDs(step.ApproverGroupIDs),
				})
			}
			signer, policy, err := h.svc.UpdateApprovalPolicy(ctx, actor, uuid.MustParse(req.SignerID), change)
			if err != nil {
				return nil, err
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditUpdateApprovalPolicy, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name(),
				Count: len(req.Body.Steps),
			})
			if err != nil {
				return nil, err
			}
			return toApprovalPolicy(req.SignerID, policy), nil
		},
	})

	route.Register(r, route.Route[requestToSignReq, json.RawMessage]{
		Method: http.MethodPost, Path: "/{signerId}/requests",
		OperationID: "requestToSign", Tags: tags, RateLimit: route.WriteLimit, Auth: readAuth,
		Description: "Open a request to sign with this signer (operator self-serve)",
		Validate: func(_ context.Context, req *requestToSignReq) error {
			return req.Body.validate()
		},
		Handler: func(ctx context.Context, req *requestToSignReq) (*json.RawMessage, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			scope, err := parseScope(req.Body.Scope, true)
			if err != nil {
				return nil, err
			}
			signer, approval, err := h.svc.RequestToSign(ctx, actor, uuid.MustParse(req.SignerID), &service.RequestToSignInput{
				Justification: req.Body.Justification, Limits: req.Body.limits(), Scope: scope, IPAddress: actor.IPAddress,
			})
			if err != nil {
				return nil, err
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditRequestToSign, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name(),
				ApprovalRequestID: approval.ID,
			})
			if err != nil {
				return nil, err
			}
			return &approval.Record, nil
		},
	})

	route.Register(r, route.Route[preApproveReq, preApproveRes]{
		Method: http.MethodPost, Path: "/{signerId}/requests/pre-approve",
		OperationID: "preApproveSigning", Tags: tags, RateLimit: route.WriteLimit, Auth: readAuth,
		Description: "Pre-approve signing for a member (admin only)",
		Validate: func(_ context.Context, req *preApproveReq) error {
			return req.Body.validate()
		},
		Handler: func(ctx context.Context, req *preApproveReq) (*preApproveRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			scope, err := parseScope(req.Body.Scope, false)
			if err != nil {
				return nil, err
			}
			in := &service.PreApproveInput{
				GranteeUserID: optionalUUID(req.Body.GranteeUserID), GranteeIdentityID: optionalUUID(req.Body.GranteeIdentityID),
				Justification: req.Body.Justification, Limits: req.Body.limits(),
			}
			if scope != nil {
				in.Scope = &scope.SigningScope
			}
			signer, result, err := h.svc.PreApprove(ctx, actor, uuid.MustParse(req.SignerID), in)
			if err != nil {
				return nil, err
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditPreApprove, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name(),
				ApprovalRequestID: result.RequestID, GranteeUserID: req.Body.GranteeUserID, GranteeIdentityID: req.Body.GranteeIdentityID,
			})
			if err != nil {
				return nil, err
			}
			return &preApproveRes{Request: result.Request, Grant: result.Grant}, nil
		},
	})
}
