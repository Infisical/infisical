// Package handler exposes delegations under /api/v1/agent-vault/delegations. None of the routes accept OAuth: a
// delegation lets an identity act as other users, which no third-party application should be able to grant.
// Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-delegation-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"time"

	avhandler "github.com/infisical/api/internal/domain/agentvault/agentvault/handler"
	"github.com/infisical/api/internal/domain/agentvault/delegation/models"
	"github.com/infisical/api/internal/domain/agentvault/delegation/service"
	"github.com/infisical/api/internal/domain/agentvault/delegation/store"
	memberhandler "github.com/infisical/api/internal/domain/agentvault/member/handler"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc      *service.Service
	projects avhandler.ProjectResolver
	audit    AuditLog
}

func New(svc *service.Service, projects avhandler.ProjectResolver, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: auditLog}
}

var (
	tags           = []string{"Agent Vault Delegations"}
	userOrIdentity = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
)

type (
	listReq struct {
		MachineIdentityIDs *string `query:"machineIdentityIds"`
		Limit              int     `query:"limit" default:"100"`
		Offset             int     `query:"offset" default:"0"`
		ProjectID          *string `query:"projectId"`
		ids                []string
	}
	idReq struct {
		MachineIdentityID string  `path:"machineIdentityId"`
		ProjectID         *string `query:"projectId"`
	}
	setReq struct {
		MachineIdentityID string  `path:"machineIdentityId"`
		ProjectID         *string `query:"projectId"`
		Body              struct {
			Scope    *string   `json:"scope" enum:"all-members,selected"`
			UserIDs  *[]string `json:"userIds"`
			GroupIDs *[]string `json:"groupIds"`
		}
		users, groups []string
	}
	availableReq struct {
		MachineIdentityID string  `path:"machineIdentityId"`
		ActorType         *string `query:"actorType" enum:"user,group"`
		Search            *string `query:"search"`
		Limit             int     `query:"limit" default:"20"`
		Offset            int     `query:"offset" default:"0"`
		ProjectID         *string `query:"projectId"`
		kind              *member.Type
		search            string
	}
	subjectsReq struct {
		MachineIdentityID string  `path:"machineIdentityId"`
		ProjectID         *string `query:"projectId"`
		Body              struct {
			UserIDs  *[]string `json:"userIds"`
			GroupIDs *[]string `json:"groupIds"`
		}
		users, groups []string
	}

	viewRes   struct{ models.View }
	detailRes struct{ *service.Detail }
	listRes   struct {
		Delegations []viewRes `json:"delegations"`
		TotalCount  int       `json:"totalCount"`
	}
	detailBody struct {
		Delegation *detailRes `json:"delegation"`
	}
	viewBody struct {
		Delegation viewRes `json:"delegation"`
	}
	memberRes     struct{ member.Member }
	availableBody struct {
		Members    []memberRes `json:"members"`
		TotalCount int         `json:"totalCount"`
	}
)

func stamp(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func (v viewRes) fields() map[string]any {
	users := make([]map[string]any, len(v.Users))
	for i, u := range v.Users {
		users[i] = map[string]any{"id": u.ID, "username": u.Username, "email": u.Email, "firstName": u.FirstName,
			"lastName": u.LastName, "addedAt": stamp(u.AddedAt)}
	}
	groups := make([]map[string]any, len(v.Groups))
	for i, g := range v.Groups {
		groups[i] = map[string]any{"id": g.ID, "name": g.Name, "addedAt": stamp(g.AddedAt)}
	}
	return map[string]any{"machineIdentity": map[string]any{"id": v.MachineIdentity.ID, "name": v.MachineIdentity.Name},
		"scope": v.Scope, "users": users, "groups": groups, "createdAt": stamp(v.CreatedAt), "updatedAt": stamp(v.UpdatedAt)}
}

func (v viewRes) MarshalJSON() ([]byte, error) { return json.Marshal(v.fields()) }

func items(list []models.Item) []map[string]any {
	out := make([]map[string]any, len(list))
	for i, it := range list {
		out[i] = map[string]any{"id": it.ID, "name": it.Name}
	}
	return out
}

func addMissing(fields map[string]any, m models.Missing) {
	fields["missingAccessBundles"], fields["missingServices"], fields["missingSkills"] = items(m.AccessBundles), items(m.Services), items(m.Skills)
}

func (d detailRes) MarshalJSON() ([]byte, error) {
	fields := viewRes{d.View}.fields()
	for i, u := range fields["users"].([]map[string]any) {
		addMissing(u, d.UserMissing[i])
	}
	for i, g := range fields["groups"].([]map[string]any) {
		addMissing(g, d.GroupMissing[i])
	}
	addMissing(fields, d.Missing)
	return json.Marshal(fields)
}

func (m memberRes) MarshalJSON() ([]byte, error) {
	return json.Marshal(memberhandler.MemberFields(m.Member))
}

func checkIdentityID(id string) []errutil.Issue {
	if validate.IsUUID(id) {
		return nil
	}
	return []errutil.Issue{errutil.InvalidString("uuid", "machineIdentityId")}
}

// subjectIDs checks one list of ids and drops repeats, as the zod transform does.
func subjectIDs(ids *[]string, field string) ([]string, []errutil.Issue) {
	var issues []errutil.Issue
	out := []string{}
	if ids == nil {
		return out, nil
	}
	for i, id := range *ids {
		if !validate.IsUUID(id) {
			issues = append(issues, errutil.InvalidString("uuid", field, i))
		}
		if !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	if len(*ids) > models.MaxSubjects {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, models.MaxSubjects, "Array must contain at most 100 element(s)", field))
	}
	return out, issues
}

func validateList(_ context.Context, req *listReq) error {
	var issues []errutil.Issue
	if req.MachineIdentityIDs != nil {
		raw := strings.TrimSpace(*req.MachineIdentityIDs)
		switch {
		case len([]rune(raw)) > 100*40:
			issues = append(issues, errutil.TooBig(errutil.SizeString, 100*40, "String must contain at most 4000 character(s)", "machineIdentityIds"))
		case raw != "":
			ids := []string{}
			for _, id := range strings.Split(raw, ",") {
				if id = strings.TrimSpace(id); !slices.Contains(ids, id) {
					ids = append(ids, id)
				}
			}
			for i, id := range ids {
				if !validate.IsUUID(id) {
					issues = append(issues, errutil.InvalidString("uuid", "machineIdentityIds", i))
				}
			}
			if len(ids) > 100 {
				issues = append(issues, errutil.TooBig(errutil.SizeArray, 100, "Array must contain at most 100 element(s)", "machineIdentityIds"))
			}
			req.ids = ids
		}
	}
	issues = append(issues, pageIssues(req.Limit, req.Offset)...)
	return errutil.Issues(append(issues, avhandler.CheckProjectID(req.ProjectID, "projectId")...)...)
}

func pageIssues(limit, offset int) []errutil.Issue {
	var issues []errutil.Issue
	if limit < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeNumber, 1, "Number must be greater than or equal to 1", "limit"))
	} else if limit > 100 {
		issues = append(issues, errutil.TooBig(errutil.SizeNumber, 100, "Number must be less than or equal to 100", "limit"))
	}
	if offset < 0 {
		issues = append(issues, errutil.TooSmall(errutil.SizeNumber, 0, "Number must be greater than or equal to 0", "offset"))
	} else if offset > 10000 {
		issues = append(issues, errutil.TooBig(errutil.SizeNumber, 10000, "Number must be less than or equal to 10000", "offset"))
	}
	return issues
}

func validateID(_ context.Context, req *idReq) error {
	return errutil.Issues(append(checkIdentityID(req.MachineIdentityID), avhandler.CheckProjectID(req.ProjectID, "projectId")...)...)
}

func validateSet(_ context.Context, req *setReq) error {
	issues := checkIdentityID(req.MachineIdentityID)
	b := &req.Body
	scopeOK := false
	switch {
	case b.Scope == nil:
		issues = append(issues, errutil.Required("string", "scope"))
	case !models.Scope(*b.Scope).Valid():
		issues = append(issues, errutil.InvalidEnum([]string{string(models.ScopeAllMembers), string(models.ScopeSelected)}, *b.Scope, "scope"))
	default:
		scopeOK = true
	}
	users, userIssues := subjectIDs(b.UserIDs, "userIds")
	groups, groupIssues := subjectIDs(b.GroupIDs, "groupIds")
	issues = append(append(issues, userIssues...), groupIssues...)
	if scopeOK && len(userIssues) == 0 && len(groupIssues) == 0 {
		named := len(users) + len(groups)
		switch models.Scope(*b.Scope) {
		case models.ScopeAllMembers:
			if named > 0 {
				issues = append(issues, errutil.Custom("A delegation to all members names no users or groups. Remove them, or set the scope to selected."))
			}
		case models.ScopeSelected:
			if named == 0 {
				issues = append(issues, errutil.Custom("Name at least one user or group, or set the scope to all-members."))
			}
		}
	}
	req.users, req.groups = users, groups
	return errutil.Issues(append(issues, avhandler.CheckProjectID(req.ProjectID, "projectId")...)...)
}

func validateSubjects(_ context.Context, req *subjectsReq) error {
	issues := checkIdentityID(req.MachineIdentityID)
	users, userIssues := subjectIDs(req.Body.UserIDs, "userIds")
	groups, groupIssues := subjectIDs(req.Body.GroupIDs, "groupIds")
	issues = append(append(issues, userIssues...), groupIssues...)
	if len(userIssues) == 0 && len(groupIssues) == 0 && len(users)+len(groups) == 0 {
		issues = append(issues, errutil.Custom("Name at least one user or group."))
	}
	req.users, req.groups = users, groups
	return errutil.Issues(append(issues, avhandler.CheckProjectID(req.ProjectID, "projectId")...)...)
}

func validateAvailable(_ context.Context, req *availableReq) error {
	issues := checkIdentityID(req.MachineIdentityID)
	if req.ActorType != nil {
		kind := member.Type(*req.ActorType)
		if kind != member.TypeUser && kind != member.TypeGroup {
			issues = append(issues, errutil.InvalidEnum([]string{"user", "group"}, *req.ActorType, "actorType"))
		}
		req.kind = &kind
	}
	in, listIssues := memberhandler.ListQuery(nil, req.Search, req.Limit, req.Offset)
	req.search = in.Search
	issues = append(issues, listIssues...)
	return errutil.Issues(append(issues, avhandler.CheckProjectID(req.ProjectID, "projectId")...)...)
}

func (h *Handler) target(ctx context.Context, projectID *string, identityID string) (*auth.Identity, service.Target, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, service.Target{}, err
	}
	id, err := avhandler.RequestedProjectID(ctx, h.projects, actor, projectID, avhandler.FromQuery)
	return actor, service.Target{ProjectID: id, IdentityID: identityID}, err
}

func auditFields(v models.View) (id, name, scope string, users []audit.AgentVaultDelegationSetEventMetadataUsersItem, groups []audit.AgentVaultDelegationSetEventMetadataGroupsItem) {
	users = make([]audit.AgentVaultDelegationSetEventMetadataUsersItem, len(v.Users))
	for i, u := range v.Users {
		users[i] = audit.AgentVaultDelegationSetEventMetadataUsersItem{UserID: u.ID, UserName: u.Username}
	}
	groups = make([]audit.AgentVaultDelegationSetEventMetadataGroupsItem, len(v.Groups))
	for i, g := range v.Groups {
		groups[i] = audit.AgentVaultDelegationSetEventMetadataGroupsItem{GroupID: g.ID, GroupName: g.Name}
	}
	return v.MachineIdentity.ID, v.MachineIdentity.Name, string(v.Scope), users, groups
}

func (h *Handler) recordSet(ctx context.Context, actor *auth.Identity, projectID string, v models.View) {
	id, name, scope, users, groups := auditFields(v)
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{Type: audit.EventTypeAgentVaultDelegationSet,
		Metadata: audit.AgentVaultDelegationSetEventMetadata{MachineIdentityID: id, MachineIdentityName: name, Scope: scope, Users: users, Groups: groups}}})
}

func (h *Handler) recordDelete(ctx context.Context, actor *auth.Identity, projectID string, v models.View) {
	id, name, scope, users, groups := auditFields(v)
	deleteUsers := make([]audit.AgentVaultDelegationDeleteEventMetadataUsersItem, len(users))
	for i, u := range users {
		deleteUsers[i] = audit.AgentVaultDelegationDeleteEventMetadataUsersItem(u)
	}
	deleteGroups := make([]audit.AgentVaultDelegationDeleteEventMetadataGroupsItem, len(groups))
	for i, g := range groups {
		deleteGroups[i] = audit.AgentVaultDelegationDeleteEventMetadataGroupsItem(g)
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{Type: audit.EventTypeAgentVaultDelegationDelete,
		Metadata: audit.AgentVaultDelegationDeleteEventMetadata{MachineIdentityID: id, MachineIdentityName: name, Scope: scope, Users: deleteUsers, Groups: deleteGroups}}})
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listAgentVaultDelegations", Tags: tags,
		Description: "List the machine identities that can start Agent Vault sessions on behalf of users",
		RateLimit:   route.ReadLimit, Auth: userOrIdentity, Validate: validateList,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, t, err := h.target(ctx, req.ProjectID, "")
			if err != nil {
				return nil, err
			}
			views, total, err := h.svc.List(ctx, actor, t.ProjectID, req.ids, store.Page{Limit: req.Limit, Offset: req.Offset})
			if err != nil {
				return nil, err
			}
			out := &listRes{Delegations: make([]viewRes, len(views)), TotalCount: total}
			for i, v := range views {
				out.Delegations[i] = viewRes{v}
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[idReq, detailBody]{
		Method: http.MethodGet, Path: "/{machineIdentityId}", OperationID: "getAgentVaultDelegation", Tags: tags,
		Description: "Get which users a machine identity can start Agent Vault sessions on behalf of. A machine identity can read its own.",
		RateLimit:   route.ReadLimit, Auth: userOrIdentity, Validate: validateID,
		Handler: func(ctx context.Context, req *idReq) (*detailBody, error) {
			actor, t, err := h.target(ctx, req.ProjectID, req.MachineIdentityID)
			if err != nil {
				return nil, err
			}
			d, err := h.svc.Get(ctx, actor, t)
			if err != nil {
				return nil, err
			}
			return &detailBody{Delegation: &detailRes{d}}, nil
		},
	})

	route.Register(r, route.Route[setReq, detailBody]{
		Method: http.MethodPut, Path: "/{machineIdentityId}", OperationID: "setAgentVaultDelegation", Tags: tags,
		Description: "Set which users a machine identity can start Agent Vault sessions on behalf of, replacing any delegation it has",
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateSet,
		Handler: func(ctx context.Context, req *setReq) (*detailBody, error) {
			actor, t, err := h.target(ctx, req.ProjectID, req.MachineIdentityID)
			if err != nil {
				return nil, err
			}
			saved, err := h.svc.Set(ctx, actor, t, models.Scope(*req.Body.Scope), req.users, req.groups)
			if err != nil {
				return nil, err
			}
			h.recordSet(ctx, actor, t.ProjectID, *saved)
			d, err := h.svc.WithMissingAccess(ctx, actor, t.ProjectID, *saved)
			if err != nil {
				return nil, err
			}
			return &detailBody{Delegation: &detailRes{d}}, nil
		},
	})

	route.Register(r, route.Route[availableReq, availableBody]{
		Method: http.MethodGet, Path: "/{machineIdentityId}/subjects/available", OperationID: "listAvailableAgentVaultDelegationSubjects",
		Tags: tags, Description: "List the Agent Vault users and groups that can still be added to a machine identity's delegation",
		RateLimit: route.ReadLimit, Auth: userOrIdentity, Validate: validateAvailable,
		Handler: func(ctx context.Context, req *availableReq) (*availableBody, error) {
			actor, t, err := h.target(ctx, req.ProjectID, req.MachineIdentityID)
			if err != nil {
				return nil, err
			}
			members, total, err := h.svc.Available(ctx, actor, t, req.kind, req.search, req.Limit, req.Offset)
			if err != nil {
				return nil, err
			}
			out := &availableBody{Members: make([]memberRes, len(members)), TotalCount: total}
			for i, m := range members {
				out.Members[i] = memberRes{m}
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[subjectsReq, detailBody]{
		Method: http.MethodPost, Path: "/{machineIdentityId}/subjects", OperationID: "addAgentVaultDelegationSubjects", Tags: tags,
		Description: "Add users and groups to a machine identity's delegation, keeping the ones it already names. Creates a delegation to the users and groups named if the machine identity has none.",
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateSubjects,
		Handler: func(ctx context.Context, req *subjectsReq) (*detailBody, error) {
			actor, t, err := h.target(ctx, req.ProjectID, req.MachineIdentityID)
			if err != nil {
				return nil, err
			}
			saved, changed, err := h.svc.AddSubjects(ctx, actor, t, req.users, req.groups)
			if err != nil {
				return nil, err
			}
			if changed {
				h.recordSet(ctx, actor, t.ProjectID, *saved)
			}
			d, err := h.svc.WithMissingAccess(ctx, actor, t.ProjectID, *saved)
			if err != nil {
				return nil, err
			}
			return &detailBody{Delegation: &detailRes{d}}, nil
		},
	})

	route.Register(r, route.Route[subjectsReq, detailBody]{
		Method: http.MethodDelete, Path: "/{machineIdentityId}/subjects", OperationID: "removeAgentVaultDelegationSubjects", Tags: tags,
		Description: "Take users and groups out of a machine identity's delegation. Taking out the last one removes the delegation, and the sessions it started for them stop working.",
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateSubjects,
		Handler: func(ctx context.Context, req *subjectsReq) (*detailBody, error) {
			actor, t, err := h.target(ctx, req.ProjectID, req.MachineIdentityID)
			if err != nil {
				return nil, err
			}
			removal, err := h.svc.RemoveSubjects(ctx, actor, t, req.users, req.groups)
			if err != nil {
				return nil, err
			}
			if removal.IsChanged {
				if removal.After != nil {
					h.recordSet(ctx, actor, t.ProjectID, *removal.After)
				} else {
					h.recordDelete(ctx, actor, t.ProjectID, removal.Before)
				}
			}
			if removal.After == nil {
				return &detailBody{}, nil
			}
			d, err := h.svc.WithMissingAccess(ctx, actor, t.ProjectID, *removal.After)
			if err != nil {
				return nil, err
			}
			return &detailBody{Delegation: &detailRes{d}}, nil
		},
	})

	route.Register(r, route.Route[idReq, viewBody]{
		Method: http.MethodDelete, Path: "/{machineIdentityId}", OperationID: "deleteAgentVaultDelegation", Tags: tags,
		Description: "Stop a machine identity from starting Agent Vault sessions on behalf of users. Sessions it already started stop working.",
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateID,
		Handler: func(ctx context.Context, req *idReq) (*viewBody, error) {
			actor, t, err := h.target(ctx, req.ProjectID, req.MachineIdentityID)
			if err != nil {
				return nil, err
			}
			deleted, err := h.svc.Delete(ctx, actor, t)
			if err != nil {
				return nil, err
			}
			h.recordDelete(ctx, actor, t.ProjectID, *deleted)
			return &viewBody{Delegation: viewRes{*deleted}}, nil
		},
	})
}
