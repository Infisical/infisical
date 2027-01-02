package handler

import (
	"context"
	"time"

	"github.com/infisical/api/internal/platform/auth"
)

type heartbeatWire struct {
	Enabled         bool       `json:"enabled"`
	IntervalSeconds *int       `json:"intervalSeconds"`
	Status          *string    `json:"status" enum:"healthy,invalid-credentials,cannot-check,unknown" doc:"Most recent check result"`
	LastCheckedAt   *time.Time `json:"lastCheckedAt"`
	LastHealthyAt   *time.Time `json:"lastHealthyAt"`
	NextCheckAt     *time.Time `json:"nextCheckAt"`
	TemplateName    string     `json:"templateName"`
	LastMessage     *string    `json:"lastMessage"`
}

type heartbeatRes struct {
	Heartbeat heartbeatWire `json:"heartbeat"`
}

func (h *Handler) getHeartbeat(ctx context.Context, req *idReq) (*heartbeatRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	v, err := h.svc.GetHeartbeat(ctx, actor, req.AccountID)
	if err != nil {
		return nil, err
	}
	return &heartbeatRes{Heartbeat: heartbeatWire{Enabled: v.Enabled, IntervalSeconds: v.IntervalSeconds, Status: v.Status,
		LastCheckedAt: v.LastCheckedAt, LastHealthyAt: v.LastHealthyAt, NextCheckAt: v.NextCheckAt,
		TemplateName: v.TemplateName, LastMessage: v.LastMessage}}, nil
}
