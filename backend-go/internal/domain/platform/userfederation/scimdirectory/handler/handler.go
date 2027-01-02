// Package handler serves the SCIM 2.0 protocol at /api/v1/scim for an org's identity provider.
package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/requestid"
)

const (
	schemaUser                  = "urn:ietf:params:scim:schemas:core:2.0:User"
	schemaGroup                 = "urn:ietf:params:scim:schemas:core:2.0:Group"
	schemaList                  = "urn:ietf:params:scim:api:messages:2.0:ListResponse"
	schemaError                 = "urn:ietf:params:scim:api:messages:2.0:Error"
	schemaServiceProviderConfig = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type userName struct {
	FamilyName string `json:"familyName"`
	GivenName  string `json:"givenName"`
}

type userEmail struct {
	Primary bool   `json:"primary"`
	Value   string `json:"value"`
	Type    string `json:"type"`
}

type scimUser struct {
	Schemas     []string    `json:"schemas"`
	ID          string      `json:"id"`
	UserName    string      `json:"userName"`
	Name        userName    `json:"name"`
	Emails      []userEmail `json:"emails"`
	DisplayName string      `json:"displayName"`
	Active      bool        `json:"active"`
}

// jsText renders a nullable name part the way a JavaScript template string does.
func jsText(part *string) string {
	if part == nil {
		return "null"
	}
	return *part
}

func orEmpty(part *string) string {
	if part == nil {
		return ""
	}
	return *part
}

func toUser(m *models.Member, displayName string) scimUser {
	user := scimUser{
		Schemas: []string{schemaUser}, ID: m.MembershipID.String(), UserName: m.SCIMUserName(),
		Name:   userName{FamilyName: orEmpty(m.LastName), GivenName: orEmpty(m.FirstName)},
		Emails: []userEmail{}, DisplayName: displayName, Active: m.IsActive,
	}
	if email := orEmpty(m.Email); email != "" {
		user.Emails = append(user.Emails, userEmail{Primary: true, Value: email, Type: "work"})
	}
	return user
}

type memberRef struct {
	Value   string `json:"value"`
	Display string `json:"display"`
}

type groupMeta struct {
	ResourceType string `json:"resourceType"`
}

type scimGroup struct {
	Schemas     []string `json:"schemas"`
	ID          string   `json:"id"`
	DisplayName string   `json:"displayName"`
	// Members is nil, and the key absent, only when a single read excluded them.
	Members *[]memberRef `json:"members,omitempty"`
	Meta    groupMeta    `json:"meta"`
}

func toGroup(view service.GroupView, display func(models.GroupMember) string) scimGroup {
	members := make([]memberRef, len(view.Members))
	for i, member := range view.Members {
		members[i] = memberRef{Value: member.MembershipID.String(), Display: display(member)}
	}
	return scimGroup{
		Schemas: []string{schemaGroup}, ID: view.Group.ID.String(), DisplayName: view.Group.Name,
		Members: &members, Meta: groupMeta{ResourceType: "Group"},
	}
}

type listBody struct {
	Resources    any      `json:"Resources"`
	ItemsPerPage int      `json:"itemsPerPage"`
	Schemas      []string `json:"schemas"`
	StartIndex   int      `json:"startIndex"`
	TotalResults int      `json:"totalResults"`
}

type errorBody struct {
	ReqID    string   `json:"reqId"`
	Schemas  []string `json:"schemas"`
	Status   int      `json:"status"`
	Detail   string   `json:"detail"`
	ScimType string   `json:"scimType,omitempty"`
}

// scimResponse writes a SCIM resource, or the SCIM error body for a refusal the service marked.
type scimResponse struct {
	body    any
	refusal *service.Refusal
}

func (s *scimResponse) Respond(w http.ResponseWriter, r *http.Request) error {
	status, body := http.StatusOK, s.body
	if s.refusal != nil {
		status = s.refusal.Status
		body = errorBody{
			ReqID: requestid.FromContext(r.Context()), Schemas: []string{schemaError},
			Status: status, Detail: s.refusal.Detail, ScimType: s.refusal.ScimType,
		}
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	// Details quote the caller's filter, which identity providers log as sent.
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(body); err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(bytes.TrimRight(encoded.Bytes(), "\n"))
	return nil
}

func answer(body any, err error) (*scimResponse, error) {
	var refusal *service.Refusal
	if errors.As(err, &refusal) {
		return &scimResponse{refusal: refusal}, nil
	}
	if err != nil {
		return nil, err
	}
	return &scimResponse{body: body}, nil
}

type supported struct {
	Supported bool `json:"supported"`
}

type serviceProviderConfig struct {
	Schemas          []string  `json:"schemas"`
	DocumentationURI string    `json:"documentationUri,omitempty"`
	Patch            supported `json:"patch"`
	Bulk             struct {
		Supported      bool `json:"supported"`
		MaxOperations  int  `json:"maxOperations"`
		MaxPayloadSize int  `json:"maxPayloadSize"`
	} `json:"bulk"`
	Filter struct {
		Supported  bool `json:"supported"`
		MaxResults int  `json:"maxResults"`
	} `json:"filter"`
	ChangePassword        supported              `json:"changePassword"`
	Sort                  supported              `json:"sort"`
	Etag                  supported              `json:"etag"`
	AuthenticationSchemes []authenticationScheme `json:"authenticationSchemes"`
	Meta                  struct {
		ResourceType string `json:"resourceType"`
		Location     string `json:"location,omitempty"`
	} `json:"meta"`
}

type authenticationScheme struct {
	Type             string `json:"type"`
	Name             string `json:"name"`
	Description      string `json:"description"`
	SpecURI          string `json:"specUri,omitempty"`
	DocumentationURI string `json:"documentationUri,omitempty"`
	Primary          bool   `json:"primary,omitempty"`
}

type listUsersReq struct {
	StartIndex int    `query:"startIndex" default:"1"`
	Count      int    `query:"count" default:"20"`
	Filter     string `query:"filter"`
}

type userReq struct {
	OrgMembershipID string `path:"orgMembershipId"`
}

type listGroupsReq struct {
	StartIndex         int    `query:"startIndex" default:"1"`
	Count              int    `query:"count" default:"20"`
	Filter             string `query:"filter"`
	ExcludedAttributes string `query:"excludedAttributes"`
}

type groupReq struct {
	GroupID            string `path:"groupId"`
	ExcludedAttributes string `query:"excludedAttributes"`
}

// writeReq is a provisioning write: its body is not read until the write is ported.
type writeReq struct {
	Body map[string]any
}

type userWriteReq struct {
	OrgMembershipID string `path:"orgMembershipId"`
	Body            map[string]any
}

type groupWriteReq struct {
	GroupID string `path:"groupId"`
	Body    map[string]any
}

func (h *Handler) Register(r *route.Router) {
	scimToken := route.Auth(auth.AuthModeSCIMToken)

	route.Register(r, route.Route[route.Empty, serviceProviderConfig]{
		Method: http.MethodGet, Path: "/ServiceProviderConfig", OperationID: "getScimServiceProviderConfig",
		RateLimit: route.ReadLimit, Auth: scimToken,
		Handler: func(context.Context, *route.Empty) (*serviceProviderConfig, error) {
			config := &serviceProviderConfig{
				Schemas:          []string{schemaServiceProviderConfig},
				DocumentationURI: "https://infisical.com/docs/documentation/platform/scim/overview",
				Patch:            supported{Supported: true},
				AuthenticationSchemes: []authenticationScheme{{
					Type: "oauthbearertoken", Name: "OAuth Bearer Token",
					Description: "Authentication scheme using a bearer token",
					SpecURI:     "https://www.rfc-editor.org/rfc/rfc6750", Primary: true,
				}},
			}
			config.Filter.Supported, config.Filter.MaxResults = true, 100
			config.Meta.ResourceType = "ServiceProviderConfig"
			return config, nil
		},
	})

	route.Register(r, route.Route[listUsersReq, scimResponse]{
		Method: http.MethodGet, Path: "/Users", OperationID: "listScimUsers", Auth: scimToken,
		Handler: func(ctx context.Context, req *listUsersReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			page, err := h.svc.ListUsers(ctx, actor.OrgID, req.StartIndex, req.Count, strings.TrimSpace(req.Filter))
			if err != nil {
				return answer(nil, err)
			}
			users := make([]scimUser, len(page.Members))
			for i, member := range page.Members {
				// The list shows a missing name part as empty, where a single read shows "null".
				users[i] = toUser(member, orEmpty(member.FirstName)+" "+orEmpty(member.LastName))
			}
			return answer(listBody{Resources: users, ItemsPerPage: len(users), Schemas: []string{schemaList}, StartIndex: req.StartIndex, TotalResults: page.TotalResults}, nil)
		},
	})

	route.Register(r, route.Route[userReq, scimResponse]{
		Method: http.MethodGet, Path: "/Users/{orgMembershipId}", OperationID: "getScimUser", Auth: scimToken,
		Handler: func(ctx context.Context, req *userReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			member, err := h.svc.GetUser(ctx, actor.OrgID, strings.TrimSpace(req.OrgMembershipID))
			if err != nil {
				return answer(nil, err)
			}
			return answer(toUser(member, jsText(member.FirstName)+" "+jsText(member.LastName)), nil)
		},
	})

	route.Register(r, route.Route[listGroupsReq, scimResponse]{
		Method: http.MethodGet, Path: "/Groups", OperationID: "listScimGroups", Auth: scimToken,
		Handler: func(ctx context.Context, req *listGroupsReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			membersExcluded := false
			for _, attribute := range strings.Split(strings.TrimSpace(req.ExcludedAttributes), ",") {
				membersExcluded = membersExcluded || strings.TrimSpace(attribute) == "members"
			}
			page, err := h.svc.ListGroups(ctx, actor.OrgID, req.StartIndex, req.Count, strings.TrimSpace(req.Filter), membersExcluded)
			if err != nil {
				return answer(nil, err)
			}
			groups := make([]scimGroup, len(page.Groups))
			for i, view := range page.Groups {
				groups[i] = toGroup(view, func(m models.GroupMember) string { return orEmpty(m.FirstName) + " " + orEmpty(m.LastName) })
			}
			return answer(listBody{Resources: groups, ItemsPerPage: len(groups), Schemas: []string{schemaList}, StartIndex: req.StartIndex, TotalResults: page.TotalResults}, nil)
		},
	})

	route.Register(r, route.Route[groupReq, scimResponse]{
		Method: http.MethodGet, Path: "/Groups/{groupId}", OperationID: "getScimGroup", Auth: scimToken,
		Handler: func(ctx context.Context, req *groupReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			membersExcluded := strings.TrimSpace(req.ExcludedAttributes) == "members"
			view, err := h.svc.GetGroup(ctx, actor.OrgID, strings.TrimSpace(req.GroupID), membersExcluded)
			if err != nil {
				return answer(nil, err)
			}
			group := toGroup(*view, func(m models.GroupMember) string { return jsText(m.FirstName) + " " + jsText(m.LastName) })
			if membersExcluded {
				group.Members = nil
			}
			return answer(group, nil)
		},
	})

	notPorted := func(operation string) func(context.Context) (*scimResponse, error) {
		return func(context.Context) (*scimResponse, error) { return nil, service.NotPorted(operation) }
	}
	collectionWrites := []struct{ path, operationID, operation string }{
		{"/Users", "createScimUser", "user creation"},
		{"/Groups", "createScimGroup", "group creation"},
	}
	for _, w := range collectionWrites {
		refuse := notPorted(w.operation)
		route.Register(r, route.Route[writeReq, scimResponse]{
			Method: http.MethodPost, Path: w.path, OperationID: w.operationID, Auth: scimToken,
			Handler: func(ctx context.Context, _ *writeReq) (*scimResponse, error) { return refuse(ctx) },
		})
	}
	userWrites := []struct{ method, operationID, operation string }{
		{http.MethodPut, "replaceScimUser", "user replacement"},
		{http.MethodPatch, "patchScimUser", "user update"},
		{http.MethodDelete, "deleteScimUser", "user deletion"},
	}
	for _, w := range userWrites {
		refuse := notPorted(w.operation)
		route.Register(r, route.Route[userWriteReq, scimResponse]{
			Method: w.method, Path: "/Users/{orgMembershipId}", OperationID: w.operationID, Auth: scimToken,
			Handler: func(ctx context.Context, _ *userWriteReq) (*scimResponse, error) { return refuse(ctx) },
		})
	}
	groupWrites := []struct{ method, operationID, operation string }{
		{http.MethodPut, "replaceScimGroup", "group replacement"},
		{http.MethodPatch, "patchScimGroup", "group update"},
		{http.MethodDelete, "deleteScimGroup", "group deletion"},
	}
	for _, w := range groupWrites {
		refuse := notPorted(w.operation)
		route.Register(r, route.Route[groupWriteReq, scimResponse]{
			Method: w.method, Path: "/Groups/{groupId}", OperationID: w.operationID, Auth: scimToken,
			Handler: func(ctx context.Context, _ *groupWriteReq) (*scimResponse, error) { return refuse(ctx) },
		})
	}
}
