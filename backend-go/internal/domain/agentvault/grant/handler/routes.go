package handler

import (
	"context"
	"fmt"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Register declares the grant routes under /api/v1/agent-vault, beside the service and skill routes.
func (h *Handler) Register(r *route.Router) {
	service, skill := endpoints[0], endpoints[1]

	registerList(r, service, "/services/{serviceId}/members",
		func(ctx context.Context, req *serviceListReq) error {
			var err error
			req.input, err = listInput(service, req.ServiceID, listQuery{req.ActorType, req.Search, req.Limit, req.Offset})
			return err
		},
		func(ctx context.Context, req *serviceListReq) (*listRes[granteeRes], error) {
			return h.list(ctx, service, req.input)
		},
		func(ctx context.Context, req *serviceListReq) (*listRes[candidateRes], error) {
			return h.available(ctx, service, req.input)
		})
	registerList(r, skill, "/skills/{skillId}/members",
		func(ctx context.Context, req *skillListReq) error {
			var err error
			req.input, err = listInput(skill, req.SkillID, listQuery{req.ActorType, req.Search, req.Limit, req.Offset})
			return err
		},
		func(ctx context.Context, req *skillListReq) (*listRes[granteeRes], error) {
			return h.list(ctx, skill, req.input)
		},
		func(ctx context.Context, req *skillListReq) (*listRes[candidateRes], error) {
			return h.available(ctx, skill, req.input)
		})

	registerChanges(r, service, "/services/{serviceId}/members",
		func(_ context.Context, req *serviceChangeReq) error {
			return changeIssues(service, req.ServiceID, req.Body, "Grant a service to")
		},
		func(_ context.Context, req *serviceChangeReq) error {
			return changeIssues(service, req.ServiceID, req.Body, "Revoke a service from")
		},
		func(ctx context.Context, req *serviceChangeReq) (*addRes, error) {
			return h.add(ctx, service, req.ServiceID, req.Body)
		},
		func(ctx context.Context, req *serviceChangeReq) (*revokeRes, error) {
			return h.revoke(ctx, service, req.ServiceID, req.Body)
		})
	registerChanges(r, skill, "/skills/{skillId}/members",
		func(_ context.Context, req *skillChangeReq) error {
			return changeIssues(skill, req.SkillID, req.Body, "Grant a skill to")
		},
		func(_ context.Context, req *skillChangeReq) error {
			return changeIssues(skill, req.SkillID, req.Body, "Revoke a skill from")
		},
		func(ctx context.Context, req *skillChangeReq) (*addRes, error) {
			return h.add(ctx, skill, req.SkillID, req.Body)
		},
		func(ctx context.Context, req *skillChangeReq) (*revokeRes, error) {
			return h.revoke(ctx, skill, req.SkillID, req.Body)
		})
}

var (
	withOAuth      = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	userOrIdentity = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
)

func registerList[Req any](r *route.Router, e endpoint, path string, validate func(context.Context, *Req) error,
	list func(context.Context, *Req) (*listRes[granteeRes], error), available func(context.Context, *Req) (*listRes[candidateRes], error)) {
	noun := e.kind.Noun()
	route.Register(r, route.Route[Req, listRes[granteeRes]]{
		Method: http.MethodGet, Path: path, OperationID: "listAgentVault" + e.operationNoun + "Members", Tags: []string{e.tag},
		Description: fmt.Sprintf("List the users, machine identities and groups granted an Agent Vault %s directly. Those who reach it through an access bundle are listed on the bundle.", noun),
		RateLimit:   route.ReadLimit, Auth: withOAuth, Validate: validate, Handler: list,
	})
	route.Register(r, route.Route[Req, listRes[candidateRes]]{
		Method: http.MethodGet, Path: path + "/available", OperationID: "listAvailableAgentVault" + e.operationNoun + "Members",
		Tags:        []string{e.tag},
		Description: fmt.Sprintf("List the Agent Vault members who can still be granted a %s directly", noun),
		RateLimit:   route.ReadLimit, Auth: withOAuth, Validate: validate, Handler: available,
	})
}

func registerChanges[Req any](r *route.Router, e endpoint, path string, validateAdd, validateRevoke func(context.Context, *Req) error,
	add func(context.Context, *Req) (*addRes, error), revoke func(context.Context, *Req) (*revokeRes, error)) {
	noun := e.kind.Noun()
	route.Register(r, route.Route[Req, addRes]{
		Method: http.MethodPost, Path: path, OperationID: "addAgentVault" + e.operationNoun + "Members", Tags: []string{e.tag},
		Description: fmt.Sprintf("Grant an Agent Vault %s to users, machine identities or groups directly, without an access bundle", noun),
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateAdd, Handler: add,
	})
	route.Register(r, route.Route[Req, revokeRes]{
		Method: http.MethodDelete, Path: path, OperationID: "revokeAgentVault" + e.operationNoun + "Members", Tags: []string{e.tag},
		Description: fmt.Sprintf("Revoke the direct grant of an Agent Vault %s from users, machine identities or groups. Access through an access bundle stays.%s", noun, e.revokeNote),
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateRevoke, Handler: revoke,
	})
}
