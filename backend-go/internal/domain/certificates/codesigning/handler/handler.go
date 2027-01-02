// Package handler exposes code signing signers over HTTP.
// Spec: backend/src/server/routes/v1/signer-routers and signer-membership-routers, mounted at
// /api/v1/cert-manager/signers.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// ActiveProject resolves the Certificate Manager project a request acts on, as the TS
// inject-cert-manager-project-id plugin does for every /api/v1/cert-manager route.
type ActiveProject interface {
	Resolve(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error)
}

type AuditEventType string

const (
	AuditListSigners    AuditEventType = "get-pki-signers"
	AuditGetSigner      AuditEventType = "get-pki-signer"
	AuditUpdateSigner   AuditEventType = "update-pki-signer"
	AuditEnableSigner   AuditEventType = "enable-pki-signer"
	AuditDisableSigner  AuditEventType = "disable-pki-signer"
	AuditListOperations AuditEventType = "get-pki-signing-operations"
	AuditGetOperation   AuditEventType = "get-pki-signing-operation"
	AuditSign           AuditEventType = "pki-signer-sign"
	AuditGetPublicKey   AuditEventType = "get-pki-signer-public-key"
	AuditExportCert     AuditEventType = "export-pki-signer-certificate"
	AuditAddMember      AuditEventType = "add-pki-signer-member"
	AuditUpdateMember   AuditEventType = "update-pki-signer-member"
	AuditRemoveMember   AuditEventType = "remove-pki-signer-member"
	AuditRevokeRequest  AuditEventType = "pki-signer-revoke-request"
	AuditRequestToSign  AuditEventType = "pki-signer-request-to-sign"
	AuditPreApprove     AuditEventType = "pki-signer-pre-approve-signing"
	// AuditUpdateApprovalPolicy records the new step count in Count.
	AuditUpdateApprovalPolicy AuditEventType = "update-pki-signer-approval-policy"
)

// AuditEvent is one signer audit log entry. Only the fields of its Type are recorded.
type AuditEvent struct {
	Type        AuditEventType
	ProjectID   string
	SignerID    uuid.UUID
	Name        string
	Count       int
	Offset      int
	Limit       int
	OperationID uuid.UUID
	Member      MemberAudit
	// SigningAlgorithm is the algorithm of a signature.
	SigningAlgorithm string
	// SerialNumber is the exported certificate's serial.
	SerialNumber string
	// ApprovalRequestID is the signing approval request an event acts on.
	ApprovalRequestID uuid.UUID
	// GranteeUserID and GranteeIdentityID name who a pre-approval is for, as the request gave them.
	GranteeUserID     *string
	GranteeIdentityID *string
}

// MemberAudit is what a signer membership event records. Added and UserIDs are set only for a bulk user add.
type MemberAudit struct {
	Kind     models.MemberKind
	MemberID uuid.UUID
	Role     string
	Added    *int
	UserIDs  []string
}

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}

// TelemetryEvent names a product analytics event the signer routes send.
type TelemetryEvent string

const (
	TelemetrySigned        TelemetryEvent = "Code Signing Operation"
	TelemetryMemberAdded   TelemetryEvent = "Signer Member Added"
	TelemetryMemberUpdated TelemetryEvent = "Signer Member Updated"
	TelemetryMemberRemoved TelemetryEvent = "Signer Member Removed"
)

// Telemetry sends product analytics events. Sending never fails the request.
type Telemetry interface {
	Record(ctx context.Context, actor *auth.Identity, event TelemetryEvent, properties map[string]any)
}

type Handler struct {
	svc       *service.Service
	projects  ActiveProject
	audit     AuditLog
	telemetry Telemetry
	now       func() time.Time
}

func New(svc *service.Service, projects ActiveProject, audit AuditLog, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit, telemetry: telemetry, now: time.Now}
}

const activeProjectCookiePrefix = "infisical-cm-active-project-"

// activeProject runs on every route, because the TS plugin rejects an invalid project or an organization without
// Certificate Manager before any handler runs.
func (h *Handler) activeProject(ctx context.Context, actor *auth.Identity, explicit *string) (string, error) {
	named := ""
	if explicit != nil {
		named = *explicit
	}
	fromCookie := ""
	if cookie, err := route.Request(ctx).Cookie(activeProjectCookiePrefix + actor.OrgID.String()); err == nil {
		fromCookie = cookie.Value
	}
	return h.projects.Resolve(ctx, actor, named, fromCookie)
}

// actor reads the request actor and runs the active-project check.
func (h *Handler) actor(ctx context.Context, explicitProject *string) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	projectID, err := h.activeProject(ctx, actor, explicitProject)
	if err != nil {
		return nil, "", err
	}
	return actor, projectID, nil
}

var (
	readAuth  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	writeAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags      = []string{"PKI Signers"}
)

type signerPath struct {
	SignerID string `path:"signerId" validate:"uuid"`
}

type listReq struct {
	ProjectID      *string `query:"projectId"`
	Offset         int     `query:"offset" default:"0" validate:"min=0"`
	Limit          int     `query:"limit" default:"20" validate:"min=1,max=100"`
	Search         *string `query:"search"`
	OrderBy        string  `query:"orderBy" default:"createdAt" enum:"name,certificateNotAfter,lastSignedAt,createdAt" validate:"oneof=name certificateNotAfter lastSignedAt createdAt"`
	OrderDirection string  `query:"orderDirection" default:"desc" enum:"asc,desc" validate:"oneof=asc desc"`
}

type listRes struct {
	Signers    []listItemJSON `json:"signers"`
	TotalCount int            `json:"totalCount"`
}

type permissionsRes struct {
	Data struct {
		Permissions json.RawMessage      `json:"permissions"`
		Memberships []heldMembershipJSON `json:"memberships"`
	} `json:"data"`
}

type updateReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	Body     struct {
		Name                       *string         `json:"name"`
		Description                json.RawMessage `json:"description"`
		CertificateRenewBeforeDays json.RawMessage `json:"certificateRenewBeforeDays"`
	}
}

type statusReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	Body     struct {
		Status string `json:"status" validate:"required,oneof=active disabled" enum:"active,disabled"`
	}
}

type operationsReq struct {
	SignerID string  `path:"signerId" validate:"uuid"`
	Offset   int     `query:"offset" default:"0" validate:"min=0"`
	Limit    int     `query:"limit" default:"20" validate:"min=1,max=100"`
	Status   *string `query:"status" enum:"pending,success,failed,denied" validate:"omitempty,oneof=pending success failed denied"`
}

type operationsRes struct {
	Operations []operationJSON `json:"operations"`
	TotalCount int             `json:"totalCount"`
}

type operationReq struct {
	SignerID    string `path:"signerId" validate:"uuid"`
	OperationID string `path:"operationId" validate:"uuid"`
}

type operationRes struct {
	Operation  operationJSON `json:"operation"`
	SignerName string        `json:"signerName"`
}

func (h *Handler) Register(r *route.Router) {
	h.registerLifecycle(r)
	h.registerOperations(r)
	h.registerMembers(r)
	h.registerKeys(r)
	h.registerSign(r)
	h.registerActivity(r)
	h.registerApprovals(r)
	h.registerSigningRequests(r)
	h.registerNotImplemented(r)
}

func (h *Handler) registerLifecycle(r *route.Router) {
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listSigners", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, projectID, err := h.actor(ctx, req.ProjectID)
			if err != nil {
				return nil, err
			}
			search := ""
			if req.Search != nil {
				search = strings.TrimSpace(*req.Search)
			}
			if utf8.RuneCountInString(search) > 255 {
				return nil, errutil.Invalid("String must contain at most 255 character(s)", "search")
			}
			items, total, err := h.svc.List(ctx, actor, &service.ListInput{ProjectID: projectID, Query: store.ListQuery{
				Offset: req.Offset, Limit: req.Limit, Search: search,
				OrderBy: store.OrderBy(req.OrderBy), Descending: req.OrderDirection == "desc",
			}})
			if err != nil {
				return nil, err
			}
			now := h.now()
			res := &listRes{Signers: make([]listItemJSON, len(items)), TotalCount: total}
			for i, item := range items {
				res.Signers[i] = toListItem(item, now)
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditListSigners, ProjectID: projectID, Count: len(items), Offset: req.Offset, Limit: req.Limit,
			})
			return res, err
		},
	})

	route.Register(r, route.Route[signerPath, signerDetailJSON]{
		Method: http.MethodGet, Path: "/{signerId}",
		OperationID: "getSignerById", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *signerPath) (*signerDetailJSON, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			overview, err := h.svc.Get(ctx, actor, uuid.MustParse(req.SignerID))
			if err != nil {
				return nil, err
			}
			signer := overview.Detail.Signer
			res := toDetail(overview)
			err = h.audit.Record(ctx, actor, AuditEvent{Type: AuditGetSigner, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name()})
			return &res, err
		},
	})

	route.Register(r, route.Route[signerPath, permissionsRes]{
		Method: http.MethodGet, Path: "/{signerId}/permissions",
		OperationID: "getSignerPermissions", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *signerPath) (*permissionsRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			perm, err := h.svc.Permissions(ctx, actor, uuid.MustParse(req.SignerID))
			if err != nil {
				return nil, err
			}
			packed, err := casl.PackRules(perm.Rules())
			if err != nil {
				return nil, errutil.InternalServer("Failed to pack permissions").WithErrf("codesigning.permissions: %w", err)
			}
			res := &permissionsRes{}
			res.Data.Permissions = packed
			res.Data.Memberships = toHeldMemberships(perm.Memberships())
			return res, nil
		},
	})

	route.Register(r, route.Route[updateReq, signerJSON]{
		Method: http.MethodPatch, Path: "/{signerId}",
		OperationID: "updateSigner", Tags: tags, RateLimit: route.WriteLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *updateReq) (*signerJSON, error) {
			change, err := parseChange(req)
			if err != nil {
				return nil, err
			}
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			signer, err := h.svc.Update(ctx, actor, uuid.MustParse(req.SignerID), change)
			if err != nil {
				return nil, err
			}
			res := toSignerRow(signer)
			err = h.audit.Record(ctx, actor, AuditEvent{Type: AuditUpdateSigner, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name()})
			return &res, err
		},
	})

	route.Register(r, route.Route[statusReq, signerJSON]{
		Method: http.MethodPatch, Path: "/{signerId}/status",
		OperationID: "updateSignerStatus", Tags: tags, RateLimit: route.WriteLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *statusReq) (*signerJSON, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			disable := req.Body.Status == "disabled"
			var signer *models.Signer
			if disable {
				signer, err = h.svc.Disable(ctx, actor, uuid.MustParse(req.SignerID))
			} else {
				signer, err = h.svc.Enable(ctx, actor, uuid.MustParse(req.SignerID))
			}
			if err != nil {
				return nil, err
			}
			event := AuditEvent{Type: AuditEnableSigner, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name()}
			if disable {
				event.Type = AuditDisableSigner
			}
			res := toSignerRow(signer)
			return &res, h.audit.Record(ctx, actor, event)
		},
	})
}

func (h *Handler) registerOperations(r *route.Router) {
	route.Register(r, route.Route[operationsReq, operationsRes]{
		Method: http.MethodGet, Path: "/{signerId}/operations",
		OperationID: "listSigningOperations", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *operationsReq) (*operationsRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			q := store.OperationQuery{Offset: req.Offset, Limit: req.Limit}
			if req.Status != nil {
				status := models.OperationStatus(*req.Status)
				q.Status = &status
			}
			signer, ops, total, err := h.svc.ListOperations(ctx, actor, uuid.MustParse(req.SignerID), q)
			if err != nil {
				return nil, err
			}
			res := &operationsRes{Operations: make([]operationJSON, len(ops)), TotalCount: total}
			for i := range ops {
				res.Operations[i] = toOperation(&ops[i])
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditListOperations, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name(), Count: len(ops),
			})
			return res, err
		},
	})

	route.Register(r, route.Route[operationReq, operationRes]{
		Method: http.MethodGet, Path: "/{signerId}/operations/{operationId}",
		OperationID: "getSigningOperation", Tags: tags, RateLimit: route.ReadLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *operationReq) (*operationRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			operationID := uuid.MustParse(req.OperationID)
			signer, op, err := h.svc.GetOperation(ctx, actor, uuid.MustParse(req.SignerID), operationID)
			if err != nil {
				return nil, err
			}
			res := &operationRes{Operation: toOperation(op), SignerName: signer.Name()}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditGetOperation, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name(), OperationID: operationID,
			})
			return res, err
		},
	})
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// parseChange applies the updateSigner body schema: name is slugSchema({ min: 1, max: 64 }), description a
// trimmed nullable string of at most 256 characters, certificateRenewBeforeDays a nullable integer in [1, 30].
func parseChange(req *updateReq) (models.Change, error) {
	var change models.Change
	if req.Body.Name != nil {
		name := strings.TrimSpace(*req.Body.Name)
		switch {
		case name == "":
			return change, errutil.Invalid("name field must be at least 1 lowercase character", "name")
		case utf8.RuneCountInString(name) > 64:
			return change, errutil.Invalid("name field must be at most 64 lowercase characters", "name")
		case !slugPattern.MatchString(name):
			return change, errutil.Invalid("name field can only contain lowercase letters, numbers, and hyphens", "name")
		}
		change.Name = &name
	}
	if raw := req.Body.Description; len(raw) > 0 {
		change.Description.Set = true
		if string(raw) != "null" {
			var description string
			if err := json.Unmarshal(raw, &description); err != nil {
				return change, errutil.Invalid("Expected string, received "+jsonKind(raw), "description")
			}
			description = strings.TrimSpace(description)
			if utf8.RuneCountInString(description) > 256 {
				return change, errutil.Invalid("String must contain at most 256 character(s)", "description")
			}
			change.Description.Value = &description
		}
	}
	if raw := req.Body.CertificateRenewBeforeDays; len(raw) > 0 {
		change.RenewBeforeDays.Set = true
		if string(raw) != "null" {
			var days float64
			if err := json.Unmarshal(raw, &days); err != nil {
				return change, errutil.Invalid("Expected number, received "+jsonKind(raw), "certificateRenewBeforeDays")
			}
			switch {
			case days != float64(int(days)):
				return change, errutil.Invalid("Expected integer, received float", "certificateRenewBeforeDays")
			case days < 1:
				return change, errutil.Invalid("Number must be greater than or equal to 1", "certificateRenewBeforeDays")
			case days > 30:
				return change, errutil.Invalid("Number must be less than or equal to 30", "certificateRenewBeforeDays")
			}
			value := int(days)
			change.RenewBeforeDays.Value = &value
		}
	}
	return change, nil
}

func jsonKind(raw json.RawMessage) string {
	switch raw[0] {
	case '"':
		return "string"
	case '{':
		return "object"
	case '[':
		return "array"
	case 't', 'f':
		return "boolean"
	default:
		return "number"
	}
}
