package handler

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
)

type sharedIdentityWire struct {
	ID               uuid.UUID `json:"id"`
	Name             string    `json:"name"`
	DiscoverySources []string  `json:"discoverySources"`
}

type rotationWire struct {
	Enabled              bool                 `json:"enabled"`
	IntervalSeconds      *int                 `json:"intervalSeconds"`
	PasswordRequirements json.RawMessage      `json:"passwordRequirements"`
	RotationAccountID    *uuid.UUID           `json:"rotationAccountId"`
	RotationAccountName  *string              `json:"rotationAccountName"`
	LastRotatedAt        *time.Time           `json:"lastRotatedAt"`
	RotationStatus       *string              `json:"rotationStatus"`
	LastRotationError    *string              `json:"lastRotationError"`
	IsReady              bool                 `json:"isReady"`
	SharedIdentity       []sharedIdentityWire `json:"sharedIdentity"`
}

type rotationRes struct {
	Rotation rotationWire `json:"rotation"`
}

func (h *Handler) getRotation(ctx context.Context, req *idReq) (*rotationRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	v, err := h.svc.GetRotation(ctx, actor, req.AccountID)
	if err != nil {
		return nil, err
	}
	requirements := v.PasswordRequirements
	if requirements == nil {
		requirements = json.RawMessage("null")
	}
	shared := make([]sharedIdentityWire, 0, len(v.SharedIdentity))
	for _, s := range v.SharedIdentity {
		shared = append(shared, sharedIdentityWire{ID: s.ID, Name: s.Name, DiscoverySources: s.DiscoverySources})
	}
	return &rotationRes{Rotation: rotationWire{Enabled: v.Enabled, IntervalSeconds: v.IntervalSeconds,
		PasswordRequirements: requirements, RotationAccountID: v.RotationAccountID, RotationAccountName: v.RotationAccountName,
		LastRotatedAt: v.LastRotatedAt, RotationStatus: v.RotationStatus, LastRotationError: v.LastRotationError,
		IsReady: v.IsReady, SharedIdentity: shared}}, nil
}
