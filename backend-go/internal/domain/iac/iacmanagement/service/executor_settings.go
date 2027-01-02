package service

import (
	"context"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Gateway is what choosing a gateway as a project's executor needs to know about it.
type Gateway struct {
	Name string
	// RunsIac is set when the gateway was started with an IaC runtime.
	RunsIac bool
}

// Gateways is the gateway domain, which owns who may attach which gateway or pool.
type Gateways interface {
	AssertCanAttachGateway(ctx context.Context, actor *auth.Identity) error
	// FindGateway returns nil when the organization has no such gateway.
	FindGateway(ctx context.Context, gatewayID, orgID string) (*Gateway, error)
	AssertIndividualGatewayAllowed(ctx context.Context, orgID, gatewayID, previousGatewayID string) error
	AssertPoolAttachable(ctx context.Context, actor *auth.Identity, poolID, orgID string) error
}

// UpdateExecutor checks the actor may attach the gateway or pool, then makes it the project's executor.
func (s *Service) UpdateExecutor(ctx context.Context, actor *auth.Identity, projectID string, executor models.Executor) (*models.ProjectSettings, error) {
	if executor.GatewayID != nil {
		if err := s.deps.Gateways.AssertCanAttachGateway(ctx, actor); err != nil {
			return nil, err
		}
		gateway, err := s.deps.Gateways.FindGateway(ctx, *executor.GatewayID, actor.OrgID.String())
		if err != nil {
			return nil, err
		}
		if gateway == nil {
			return nil, errutil.NotFound("Gateway '%s' not found", *executor.GatewayID)
		}
		if !gateway.RunsIac {
			return nil, errutil.BadRequest("Gateway '%s' is not set up to run infrastructure. Start it with --iac-runtime=docker on a host that has Docker, then try again.", gateway.Name)
		}
		current, err := s.GetProjectSettings(ctx, actor, projectID)
		if err != nil {
			return nil, err
		}
		previous := ""
		if id := current.Executor().GatewayID; id != nil {
			previous = *id
		}
		if err := s.deps.Gateways.AssertIndividualGatewayAllowed(ctx, actor.OrgID.String(), *executor.GatewayID, previous); err != nil {
			return nil, err
		}
	}
	if executor.GatewayPoolID != nil {
		if err := s.deps.Gateways.AssertPoolAttachable(ctx, actor, *executor.GatewayPoolID, actor.OrgID.String()); err != nil {
			return nil, err
		}
	}
	return s.SetExecutor(ctx, actor, projectID, executor)
}
