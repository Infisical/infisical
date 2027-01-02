package service

import (
	"context"
	"errors"
	"log/slog"

	"github.com/infisical/api/internal/domain/agentvault/agentvault/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Proxy types sharing agent_vault_proxies.
const (
	ProxyTypeProxy      = "proxy"
	ProxyTypeMcpGateway = "mcp-gateway"
)

// MissingProjectIDMessage refuses a request without projectId when the org has no original project to fall back to.
const MissingProjectIDMessage = "This request has no projectId. Pass the ID of the Agent Vault project to use as projectId, or update your Infisical CLI so it sends one."

var resourceNotFound = map[store.Resource]string{
	store.ResourceAccessBundle: "Access bundle with ID '%s' not found",
	store.ResourceService:      "Service with ID '%s' not found",
	store.ResourceSkill:        "Skill with ID '%s' not found",
	store.ResourceHook:         "Hook with ID '%s' not found",
	store.ResourceProxy:        "Proxy with ID '%s' not found",
	store.ResourceSession:      "Session with ID '%s' not found",
	store.ResourceVariable:     "Variable with ID '%s' not found",
}

// ResolveProject returns the Agent Vault project a request is about. A request without projectId falls back to the
// org's original project, for CLIs that predate projects.
// TODO(port): remove the fallback with the TS one after 2027-01-04.
func (s *Service) ResolveProject(ctx context.Context, actor *auth.Identity, projectID, route string) (string, error) {
	if projectID != "" {
		found, err := s.deps.Store.FindProjectID(ctx, actor.OrgID, projectID)
		if err != nil {
			return "", err
		}
		if found == "" {
			return "", errutil.NotFound("Agent Vault project with ID '%s' not found in this organization", projectID)
		}
		return found, nil
	}
	original, err := s.deps.Store.FindOriginalProjectID(ctx, actor.OrgID)
	if err != nil {
		return "", err
	}
	if original == "" {
		return "", errutil.BadRequest("%s", MissingProjectIDMessage)
	}
	s.logger.InfoContext(ctx, "agent-vault: request without projectId used the organization's original Agent Vault project",
		slog.String("orgId", actor.OrgID.String()), slog.String("projectId", original), slog.String("route", route),
		slog.String("actorId", actor.ActorID.String()), slog.String("actorType", string(actor.Actor)))
	return original, nil
}

// FilterProjectIDs keeps the IDs that are live Agent Vault projects of the actor's org.
func (s *Service) FilterProjectIDs(ctx context.Context, actor *auth.Identity, projectIDs []string) ([]string, error) {
	return s.deps.Store.FilterProjectIDs(ctx, actor.OrgID, projectIDs)
}

// ResolveFromResource returns the project a resource belongs to. Another org's resource, one in a deleted project
// and one the actor isn't a member of are all the resource's own 404, so a response never confirms it exists.
func (s *Service) ResolveFromResource(ctx context.Context, actor *auth.Identity, resource store.Resource, id string) (string, error) {
	proxyType := ""
	if resource == store.ResourceProxy {
		proxyType = ProxyTypeProxy
	}
	return s.resolveFromRow(ctx, actor, store.ResourceLookup{Resource: resource, ID: id, OrgID: actor.OrgID, ProxyType: proxyType},
		errutil.NotFound(resourceNotFound[resource], id))
}

// ResolveFromMcpGateway returns the project an MCP gateway belongs to.
func (s *Service) ResolveFromMcpGateway(ctx context.Context, actor *auth.Identity, id string) (string, error) {
	return s.resolveFromRow(ctx, actor,
		store.ResourceLookup{Resource: store.ResourceProxy, ID: id, OrgID: actor.OrgID, ProxyType: ProxyTypeMcpGateway},
		errutil.NotFound("MCP gateway with ID '%s' not found", id))
}

func (s *Service) resolveFromRow(ctx context.Context, actor *auth.Identity, lookup store.ResourceLookup, notFound *errutil.Error) (string, error) {
	projectID, err := s.deps.Store.FindResourceProjectID(ctx, lookup)
	if err != nil {
		return "", err
	}
	if projectID == "" {
		return "", notFound
	}
	if err := s.deps.Membership.AssertAgentVaultMember(ctx, actor, projectID); err != nil {
		var appErr *errutil.Error
		if errors.As(err, &appErr) && appErr.Name == "ProjectMembershipNotFound" {
			return "", notFound
		}
		return "", err
	}
	return projectID, nil
}
