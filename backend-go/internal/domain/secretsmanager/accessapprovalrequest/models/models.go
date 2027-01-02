// Package models holds the read shapes of secret access requests. The requests themselves live in the shared
// approvals tables and are changed only through the approvals domain; this package projects them onto the legacy
// access request contract the TS routes keep.
package models

import (
	"encoding/json"
	"time"
)

type Status string

const (
	StatusPending  Status = "pending"
	StatusApproved Status = "approved"
	StatusRejected Status = "rejected"
	StatusRevoked  Status = "revoked"
)

const (
	requestStatusCancelled = "cancelled"
	grantStatusActive      = "active"
	grantStatusRevoked     = "revoked"
	decisionApproved       = "approved"
	decisionRejected       = "rejected"
)

type Request struct {
	ID             string
	ProjectID      string
	OrganizationID string
	PolicyID       *string
	RequesterID    *string
	RequesterName  string
	RequesterEmail string
	Status         string
	Justification  *string
	CurrentStep    int
	RequestData    json.RawMessage
	ExpiresAt      *time.Time
	CreatedAt      time.Time
	UpdatedAt      time.Time
	Grant          *Grant
	PrivilegeID    *string
}

type Grant struct {
	ID              string
	RequestID       *string
	Status          string
	RevokedByUserID *string
	RevokedAt       *time.Time
	CreatedAt       *time.Time
	IsBreakGlass    bool
	BypassReason    *string
}

func (g *Grant) IsActive() bool { return g != nil && g.Status == grantStatusActive }

type Approval struct {
	RequestID      string
	ApproverUserID string
	Decision       string
	CreatedAt      *time.Time
}

type Privilege struct {
	ID                       string
	GrantID                  string
	ActorUserID              *string
	ProjectID                *string
	IsTemporary              bool
	TemporaryMode            *string
	TemporaryRange           *string
	TemporaryAccessStartTime *time.Time
	TemporaryAccessEndTime   *time.Time
	Permissions              json.RawMessage
}

type User struct {
	ID        string
	Email     *string
	Username  string
	FirstName *string
	LastName  *string
}

type GroupMember struct {
	GroupID string
	UserID  string
}

type OrgMembership struct {
	UserID   string
	IsActive bool
}

// Data is the secret access payload stored in approval_requests."requestData".
type Data struct {
	Permissions    json.RawMessage `json:"permissions"`
	IsTemporary    bool            `json:"isTemporary"`
	TemporaryRange *string         `json:"temporaryRange"`
}

// ParseData ports parseSecretAccessRequestData: anything but {version: 1, requestData: {...}} with a boolean
// isTemporary and a present, string-or-null temporaryRange is unreadable and reads as absent.
func ParseData(raw json.RawMessage) *Data {
	var envelope struct {
		Version     *int `json:"version"`
		RequestData *struct {
			Permissions    json.RawMessage `json:"permissions"`
			IsTemporary    *bool           `json:"isTemporary"`
			TemporaryRange json.RawMessage `json:"temporaryRange"`
		} `json:"requestData"`
	}
	if json.Unmarshal(raw, &envelope) != nil || envelope.Version == nil || *envelope.Version != 1 || envelope.RequestData == nil {
		return nil
	}
	in := envelope.RequestData
	// temporaryRange is required but nullable; a json.RawMessage keeps a literal null, so only an absent key is empty.
	if in.IsTemporary == nil || len(in.TemporaryRange) == 0 {
		return nil
	}
	var temporaryRange *string
	if json.Unmarshal(in.TemporaryRange, &temporaryRange) != nil {
		return nil
	}
	return &Data{Permissions: in.Permissions, IsTemporary: *in.IsTemporary, TemporaryRange: temporaryRange}
}

// Legacy is the access_approval_requests row the routes still return.
type Legacy struct {
	ID                string
	PolicyID          *string
	RequestedByUserID string
	IsTemporary       bool
	TemporaryRange    *string
	Permissions       json.RawMessage
	Note              *string
	PrivilegeID       *string
	Status            Status
	ExpiresAt         *time.Time
	ApprovedAt        *time.Time
	ApprovedByUserID  *string
	RevokedAt         *time.Time
	RevokedByUserID   *string
	CreatedAt         time.Time
	UpdatedAt         time.Time
	BypassReason      *string
}

// ToLegacy ports toLegacyAccessApprovalRequestFields; ok is false when the requester or payload is gone.
func (r *Request) ToLegacy(approvedByUserID *string) (Legacy, bool) {
	data := ParseData(r.RequestData)
	if r.RequesterID == nil || data == nil {
		return Legacy{}, false
	}
	status := Status(r.Status)
	revoked := r.Grant != nil && r.Grant.Status == grantStatusRevoked
	if revoked {
		status = StatusRevoked
	} else if r.Status == requestStatusCancelled {
		status = StatusRejected
	}
	out := Legacy{ID: r.ID, PolicyID: r.PolicyID, RequestedByUserID: *r.RequesterID, IsTemporary: data.IsTemporary,
		TemporaryRange: data.TemporaryRange, Permissions: data.Permissions, Note: r.Justification, PrivilegeID: r.PrivilegeID,
		Status: status, ExpiresAt: r.ExpiresAt, ApprovedByUserID: approvedByUserID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
	if revoked {
		out.PrivilegeID = nil
	}
	if g := r.Grant; g != nil {
		out.ApprovedAt, out.RevokedAt, out.RevokedByUserID = g.CreatedAt, g.RevokedAt, g.RevokedByUserID
		if g.IsBreakGlass {
			out.BypassReason = g.BypassReason
		}
	}
	return out, true
}

// IsCancelled reports a request the approvals domain closed without a decision.
func (r *Request) IsCancelled() bool { return r.Status == requestStatusCancelled }

// IsExpired ports isApprovalRequestExpired.
func IsExpired(expiresAt *time.Time, now time.Time) bool {
	return expiresAt != nil && expiresAt.Before(now)
}

func IsApprovedDecision(decision string) bool { return decision == decisionApproved }
func IsRejectedDecision(decision string) bool { return decision == decisionRejected }

// Scope is the environment and secret path every rule of a request targets.
type Scope struct {
	EnvSlug    string
	SecretPath string
}

// ReadRequestedScope ports readRequestedScope: the scope of the first rule, or nil when it has none.
func ReadRequestedScope(permissions json.RawMessage) *Scope {
	var rules []json.RawMessage
	if json.Unmarshal(permissions, &rules) != nil || len(rules) == 0 {
		return nil
	}
	var first []json.RawMessage
	if json.Unmarshal(rules[0], &first) != nil || len(first) < 3 {
		return nil
	}
	var conditions struct {
		Environment any `json:"environment"`
		SecretPath  *struct {
			Glob any `json:"$glob"`
		} `json:"secretPath"`
	}
	if json.Unmarshal(first[2], &conditions) != nil || conditions.SecretPath == nil {
		return nil
	}
	env, okEnv := conditions.Environment.(string)
	path, okPath := conditions.SecretPath.Glob.(string)
	if !okEnv || !okPath {
		return nil
	}
	return &Scope{EnvSlug: env, SecretPath: path}
}
