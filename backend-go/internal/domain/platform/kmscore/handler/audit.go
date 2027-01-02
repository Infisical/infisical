package handler

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
)

type AuditEventType string

const (
	AuditCreateKms AuditEventType = "create-kms"
	AuditUpdateKms AuditEventType = "update-kms"
	AuditDeleteKms AuditEventType = "delete-kms"
	AuditGetKms    AuditEventType = "get-kms"
)

// AuditEvent is one external KMS audit log entry. Provider and Description
// are recorded for create and update only; Name is nil when an update sent none.
type AuditEvent struct {
	Type        AuditEventType
	KmsID       uuid.UUID
	Name        *string
	Provider    string
	Description *string
}

// AuditLog records an event in the audit log of the actor's organization.
type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}
