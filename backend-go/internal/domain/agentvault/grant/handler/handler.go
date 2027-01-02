// Package handler exposes the direct grants of an Agent Vault service or skill under its members routes.
// Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-grant-endpoints.ts.
package handler

import (
	"context"
	"encoding/json"
	"time"

	avhandler "github.com/infisical/api/internal/domain/agentvault/agentvault/handler"
	"github.com/infisical/api/internal/domain/agentvault/grant/models"
	"github.com/infisical/api/internal/domain/agentvault/grant/service"
	memberhandler "github.com/infisical/api/internal/domain/agentvault/member/handler"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

// AuditLog records a grant change per member.
type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

// Projects resolves the project a service or skill belongs to; another org's, or one the actor can't see, is a 404.
type Projects interface {
	ResolveGrantProject(ctx context.Context, actor *auth.Identity, kind models.Kind, id string) (string, error)
}

type Handler struct {
	svc      *service.Service
	projects Projects
	audit    AuditLog
}

func New(svc *service.Service, projects Projects, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: auditLog}
}

// endpoint is what differs between the service and the skill grant routes.
type endpoint struct {
	kind          models.Kind
	idParam       string
	operationNoun string
	tag           string
	revokeNote    string
	addEvent      audit.EventType
	removeEvent   audit.EventType
}

var endpoints = []endpoint{
	{kind: models.KindService, idParam: "serviceId", operationNoun: "Service", tag: "Agent Vault Services",
		revokeNote: " Members who reach the service only through this grant lose their personal values for it.",
		addEvent:   audit.EventTypeAgentVaultServiceMemberAdd, removeEvent: audit.EventTypeAgentVaultServiceMemberRemove},
	{kind: models.KindSkill, idParam: "skillId", operationNoun: "Skill", tag: "Agent Vault Skills",
		addEvent: audit.EventTypeAgentVaultSkillMemberAdd, removeEvent: audit.EventTypeAgentVaultSkillMemberRemove},
}

type (
	listQuery struct {
		ActorType *string `query:"actorType" enum:"user,machineIdentity,group"`
		Search    *string `query:"search"`
		Limit     int     `query:"limit" default:"20"`
		Offset    int     `query:"offset" default:"0"`
	}
	serviceListReq struct {
		ServiceID string  `path:"serviceId"`
		ActorType *string `query:"actorType" enum:"user,machineIdentity,group"`
		Search    *string `query:"search"`
		Limit     int     `query:"limit" default:"20"`
		Offset    int     `query:"offset" default:"0"`
		input     service.ListInput
	}
	skillListReq struct {
		SkillID   string  `path:"skillId"`
		ActorType *string `query:"actorType" enum:"user,machineIdentity,group"`
		Search    *string `query:"search"`
		Limit     int     `query:"limit" default:"20"`
		Offset    int     `query:"offset" default:"0"`
		input     service.ListInput
	}
	serviceChangeReq struct {
		ServiceID string `path:"serviceId"`
		Body      avhandler.ActorIDs
	}
	skillChangeReq struct {
		SkillID string `path:"skillId"`
		Body    avhandler.ActorIDs
	}

	granteeRes struct {
		service.Listed[models.Grantee]
	}
	candidateRes struct {
		service.Listed[member.Member]
	}
	listRes[T any] struct {
		Members    []T `json:"members"`
		TotalCount int `json:"totalCount"`
	}
	refRes     struct{ member.Ref }
	createdRes struct{ service.Changed }
	addRes     struct {
		Members []createdRes `json:"members"`
		Skipped []refRes     `json:"skipped"`
	}
	revokeRes struct {
		Members []refRes `json:"members"`
		Skipped []refRes `json:"skipped"`
	}
)

func namedRefs(refs []models.NamedRef) []map[string]any {
	out := make([]map[string]any, len(refs))
	for i, r := range refs {
		out[i] = map[string]any{"id": r.ID, "name": r.Name}
	}
	return out
}

func otherAccess(o models.OtherAccess) map[string]any {
	return map[string]any{"isAdmin": o.IsAdmin, "accessBundles": namedRefs(o.AccessBundles), "groups": namedRefs(o.Groups)}
}

// MarshalJSON writes AgentVaultMemberSchema: only the fields of the grantee's kind.
func (g granteeRes) MarshalJSON() ([]byte, error) {
	a := g.Item.Actor
	fields := map[string]any{"type": a.Type, "id": a.ID, "grantedAt": g.Item.GrantedAt.UTC().Format(time.RFC3339Nano),
		"otherAccess": otherAccess(g.OtherAccess)}
	switch a.Type {
	case member.TypeUser:
		fields["username"], fields["email"], fields["firstName"], fields["lastName"] = a.Username, a.Email, a.FirstName, a.LastName
		fields["isOrgMembershipPending"] = a.IsOrgMembershipPending
	case member.TypeMachineIdentity, member.TypeGroup:
		fields["name"] = a.Name
	}
	return json.Marshal(fields)
}

func (c candidateRes) MarshalJSON() ([]byte, error) {
	fields := memberhandler.MemberFields(c.Item)
	fields["otherAccess"] = otherAccess(c.OtherAccess)
	return json.Marshal(fields)
}

func (r refRes) MarshalJSON() ([]byte, error) {
	return json.Marshal(map[string]any{"type": r.Type, "id": r.ID})
}

func (c createdRes) MarshalJSON() ([]byte, error) {
	return json.Marshal(map[string]any{"type": c.Type, "id": c.ID, "grantedAt": c.GrantedAt.UTC().Format(time.RFC3339Nano)})
}

func checkID(id, param string) []errutil.Issue {
	if validate.IsUUID(id) {
		return nil
	}
	return []errutil.Issue{errutil.InvalidString("uuid", param)}
}

func listInput(e endpoint, id string, q listQuery) (service.ListInput, error) {
	issues := checkID(id, e.idParam)
	in, queryIssues := memberhandler.ListQuery(q.ActorType, q.Search, q.Limit, q.Offset)
	issues = append(issues, queryIssues...)
	return service.ListInput{Resource: service.Resource{Kind: e.kind, ID: id}, Type: in.Type, Search: in.Search,
		Limit: in.Limit, Offset: in.Offset}, errutil.Issues(issues...)
}

func changeIssues(e endpoint, id string, body avhandler.ActorIDs, action string) error {
	issues := checkID(id, e.idParam)
	issues = append(issues, body.Check()...)
	issues = append(issues, avhandler.CheckNamedCount(body.Count(), action)...)
	return errutil.Issues(issues...)
}

func (h *Handler) resource(ctx context.Context, e endpoint, id string) (*auth.Identity, service.Resource, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, service.Resource{}, err
	}
	projectID, err := h.projects.ResolveGrantProject(ctx, actor, e.kind, id)
	return actor, service.Resource{ProjectID: projectID, Kind: e.kind, ID: id}, err
}

func (h *Handler) list(ctx context.Context, e endpoint, in service.ListInput) (*listRes[granteeRes], error) {
	actor, resource, err := h.resource(ctx, e, in.ID)
	if err != nil {
		return nil, err
	}
	in.Resource = resource
	listed, total, err := h.svc.ListMembers(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	out := &listRes[granteeRes]{Members: make([]granteeRes, len(listed)), TotalCount: total}
	for i, l := range listed {
		out.Members[i] = granteeRes{l}
	}
	return out, nil
}

func (h *Handler) available(ctx context.Context, e endpoint, in service.ListInput) (*listRes[candidateRes], error) {
	actor, resource, err := h.resource(ctx, e, in.ID)
	if err != nil {
		return nil, err
	}
	in.Resource = resource
	listed, total, err := h.svc.ListAvailable(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	out := &listRes[candidateRes]{Members: make([]candidateRes, len(listed)), TotalCount: total}
	for i, l := range listed {
		out.Members[i] = candidateRes{l}
	}
	return out, nil
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, e endpoint, event audit.EventType, t models.Target, m service.Changed) {
	var n *string
	if m.Name != nil {
		n = &m.Name.Name
	}
	var userID, userName, userEmail, groupID, groupName, identityID, identityName *string
	id := m.ID
	switch m.Type {
	case member.TypeUser:
		userID, userName = &id, n
		if m.Name != nil && m.Name.Email != nil && *m.Name.Email != "" {
			userEmail = m.Name.Email
		}
	case member.TypeGroup:
		groupID, groupName = &id, n
	case member.TypeMachineIdentity:
		identityID, identityName = &id, n
	}
	var metadata any
	switch {
	case e.kind == models.KindService && event == e.addEvent:
		metadata = audit.AgentVaultServiceMemberAddEventMetadata{ServiceID: t.ID, ServiceName: t.Name, UserID: userID, UserName: userName,
			UserEmail: userEmail, GroupID: groupID, GroupName: groupName, MachineIdentityID: identityID, MachineIdentityName: identityName}
	case e.kind == models.KindService:
		metadata = audit.AgentVaultServiceMemberRemoveEventMetadata{ServiceID: t.ID, ServiceName: t.Name, UserID: userID, UserName: userName,
			UserEmail: userEmail, GroupID: groupID, GroupName: groupName, MachineIdentityID: identityID, MachineIdentityName: identityName}
	case event == e.addEvent:
		metadata = audit.AgentVaultSkillMemberAddEventMetadata{SkillID: t.ID, SkillName: t.Name, UserID: userID, UserName: userName,
			UserEmail: userEmail, GroupID: groupID, GroupName: groupName, MachineIdentityID: identityID, MachineIdentityName: identityName}
	default:
		metadata = audit.AgentVaultSkillMemberRemoveEventMetadata{SkillID: t.ID, SkillName: t.Name, UserID: userID, UserName: userName,
			UserEmail: userEmail, GroupID: groupID, GroupName: groupName, MachineIdentityID: identityID, MachineIdentityName: identityName}
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{Type: event, Metadata: metadata}})
}

func (h *Handler) add(ctx context.Context, e endpoint, id string, body avhandler.ActorIDs) (*addRes, error) {
	actor, resource, err := h.resource(ctx, e, id)
	if err != nil {
		return nil, err
	}
	change, err := h.svc.Add(ctx, actor, resource, body.Users(), body.Groups(), body.Identities())
	if err != nil {
		return nil, err
	}
	out := &addRes{Members: make([]createdRes, len(change.Members)), Skipped: make([]refRes, len(change.Skipped))}
	for i, m := range change.Members {
		out.Members[i] = createdRes{m}
		h.record(ctx, actor, resource.ProjectID, e, e.addEvent, change.Target, m)
	}
	for i, s := range change.Skipped {
		out.Skipped[i] = refRes{s}
	}
	return out, nil
}

func (h *Handler) revoke(ctx context.Context, e endpoint, id string, body avhandler.ActorIDs) (*revokeRes, error) {
	actor, resource, err := h.resource(ctx, e, id)
	if err != nil {
		return nil, err
	}
	change, err := h.svc.Remove(ctx, actor, resource, body.Users(), body.Groups(), body.Identities())
	if err != nil {
		return nil, err
	}
	out := &revokeRes{Members: make([]refRes, len(change.Members)), Skipped: make([]refRes, len(change.Skipped))}
	for i, m := range change.Members {
		out.Members[i] = refRes{m.Ref}
		h.record(ctx, actor, resource.ProjectID, e, e.removeEvent, change.Target, m)
	}
	for i, s := range change.Skipped {
		out.Skipped[i] = refRes{s}
	}
	return out, nil
}
