package service

import (
	"context"
	"errors"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	listPlanRefusal  = "Failed to list audit logs due to plan restriction. Upgrade your plan to view audit logs."
	countPlanRefusal = "Failed to count audit logs due to plan restriction. Upgrade your plan to view audit logs."
)

// ReadAccess asserts the actor may read audit logs (the AuditLogs subject, action read).
type ReadAccess interface {
	AssertOrgRead(ctx context.Context, actor *auth.Identity) error
	// AssertProjectRead also refuses a project that does not exist or is not in the actor's organization.
	AssertProjectRead(ctx context.Context, actor *auth.Identity, projectID string) error
}

// Plan answers whether the organization's plan includes audit logs.
type Plan interface {
	IncludesAuditLogs(ctx context.Context, orgID string) (bool, error)
}

type QueryDeps struct {
	// Logs reads outside a transaction.
	Logs   store.Reader
	Access ReadAccess
	Plan   Plan
}

// Query reads an organization's stored audit logs.
type Query struct {
	deps *QueryDeps
}

func NewQuery(deps *QueryDeps) *Query {
	return &Query{deps: deps}
}

// ReadInput is the filters of a read; OrgID is taken from the actor.
type ReadInput struct {
	models.FilterInput
	// Certificate narrows to one certificate's events by id, serial number, thumbprint or common name.
	Certificate string
}

// List returns the matching logs, newest first.
func (s *Query) List(ctx context.Context, actor *auth.Identity, in *ReadInput, page models.Page) ([]*models.Log, error) {
	filter, err := s.prepare(ctx, actor, in, listPlanRefusal)
	if err != nil {
		return nil, err
	}
	if filter == nil {
		return []*models.Log{}, nil
	}
	return s.deps.Logs.Find(ctx, filter, page)
}

// Count counts matching logs up to models.MatchCountCap; past it, the cap and truncated.
func (s *Query) Count(ctx context.Context, actor *auth.Identity, in *ReadInput) (count int, truncated bool, err error) {
	filter, err := s.prepare(ctx, actor, in, countPlanRefusal)
	if err != nil || filter == nil {
		return 0, false, err
	}
	// One past the cap tells a full window from a larger one.
	matched, err := s.deps.Logs.CountMatches(ctx, filter, models.MatchCountCap+1)
	if err != nil {
		return 0, false, err
	}
	if matched > models.MatchCountCap {
		return models.MatchCountCap, true, nil
	}
	return matched, false, nil
}

// prepare checks access, then the plan, then builds the filter: the order decides which refusal a
// caller sees. A nil filter means nothing can match.
func (s *Query) prepare(ctx context.Context, actor *auth.Identity, in *ReadInput, planRefusal string) (*models.Filter, error) {
	if in.ProjectID != "" {
		// TODO(port): pam - a PAM project narrows its logs with its own scope.
		if err := s.deps.Access.AssertProjectRead(ctx, actor, in.ProjectID); err != nil {
			return nil, err
		}
	} else if err := s.deps.Access.AssertOrgRead(ctx, actor); err != nil {
		return nil, err
	}

	included, err := s.deps.Plan.IncludesAuditLogs(ctx, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if !included {
		return nil, errutil.BadRequest("%s", planRefusal)
	}

	input := in.FilterInput
	input.OrgID = actor.OrgID.String()
	filter, err := models.NewFilter(&input)
	var unfilterable models.UnfilterableActorError
	if errors.As(err, &unfilterable) {
		return nil, errutil.BadRequest("%s", unfilterable.Error())
	}
	if err != nil || filter == nil {
		return nil, err
	}
	if in.Certificate != "" {
		// TODO(port): cert-manager - the certificate filter is resolved by Cert Manager.
		return nil, errutil.InternalServer("Filtering audit logs by certificate is not implemented").WithStatus(501).WithName("NotImplemented")
	}
	return filter, nil
}
