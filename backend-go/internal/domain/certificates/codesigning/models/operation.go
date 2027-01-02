package models

import (
	"strings"
	"time"

	"github.com/google/uuid"
)

// OperationStatus is the outcome of one signing operation.
type OperationStatus string

const (
	OperationPending OperationStatus = "pending"
	OperationSuccess OperationStatus = "success"
	OperationFailed  OperationStatus = "failed"
	OperationDenied  OperationStatus = "denied"
)

// OperationActor is who the operation's actor is now, read from the user and identity tables.
type OperationActor struct {
	UserEmail     *string
	UserUsername  *string
	UserFirstName *string
	UserLastName  *string
	IdentityName  *string
	// ProjectMembershipID is the user's project membership, when they still have one.
	ProjectMembershipID *uuid.UUID
}

// Operation is one recorded signing operation (a pki_signing_operations row) with its actor.
type Operation struct {
	ID               uuid.UUID
	SignerID         uuid.UUID
	ProjectID        string
	Status           OperationStatus
	SigningAlgorithm string
	DataHash         string
	ActorType        string
	ActorID          uuid.UUID
	ActorName        *string
	ApprovalGrantID  *uuid.UUID
	ClientMetadata   []byte
	ErrorMessage     *string
	CreatedAt        time.Time
	Actor            OperationActor
}

// DisplayActorName is the name recorded with the operation, else the user's full name, email or username, or the
// identity's name.
func (o *Operation) DisplayActorName() *string {
	if o.ActorName != nil && *o.ActorName != "" {
		return o.ActorName
	}
	nonEmpty := func(values ...*string) *string {
		for _, v := range values {
			if v != nil && *v != "" {
				return v
			}
		}
		return nil
	}
	switch o.ActorType {
	case "user":
		var parts []string
		for _, part := range []*string{o.Actor.UserFirstName, o.Actor.UserLastName} {
			if part != nil && *part != "" {
				parts = append(parts, *part)
			}
		}
		if len(parts) > 0 {
			name := strings.Join(parts, " ")
			return &name
		}
		return nonEmpty(o.Actor.UserEmail, o.Actor.UserUsername)
	case "identity":
		return nonEmpty(o.Actor.IdentityName)
	}
	return nil
}
