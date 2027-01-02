package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type memberRefIn struct {
	Value   string  `json:"value"`
	Display *string `json:"display"`
}

type createGroupReq struct {
	Body struct {
		Schemas     []string      `json:"schemas"`
		DisplayName *string       `json:"displayName" validate:"required"`
		Members     []memberRefIn `json:"members"`
	}
}

type replaceGroupReq struct {
	GroupID string `path:"groupId"`
	Body    struct {
		Schemas     []string      `json:"schemas"`
		ID          *string       `json:"id" validate:"required"`
		DisplayName *string       `json:"displayName" validate:"required"`
		Members     []memberRefIn `json:"members" validate:"required"`
	}
}

type patchOperationIn struct {
	Op    string          `json:"op" validate:"oneof=remove Remove add Add replace Replace"`
	Path  *string         `json:"path"`
	Value json.RawMessage `json:"value"`
}

type patchGroupReq struct {
	GroupID string `path:"groupId"`
	Body    struct {
		Schemas    []string           `json:"schemas"`
		Operations []patchOperationIn `json:"Operations" validate:"required,dive"`
	}
}

func membershipIDsOf(members []memberRefIn) []string {
	ids := make([]string, len(members))
	for i, member := range members {
		ids[i] = member.Value
	}
	return ids
}

func toPatchOperations(in []patchOperationIn) ([]models.PatchOperation, error) {
	operations := make([]models.PatchOperation, len(in))
	for i, op := range in {
		operation := models.PatchOperation{Op: op.Op}
		if op.Path != nil {
			operation.Path = strings.TrimSpace(*op.Path)
		} else if strings.EqualFold(op.Op, "remove") {
			return nil, errutil.Invalid("Required", "Operations", i, "path")
		}
		if len(op.Value) > 0 {
			operation.HasValue = true
			if err := json.Unmarshal(op.Value, &operation.Value); err != nil {
				return nil, errutil.Invalid("Invalid value", "Operations", i, "value")
			}
		}
		operations[i] = operation
	}
	return operations, nil
}

func writtenGroup(written *service.GroupWrite, display func(models.GroupMember) string) scimGroup {
	return toGroup(service.GroupView{Group: &written.Group, Members: written.Members}, display)
}

func displayOrEmpty(m models.GroupMember) string {
	return orEmpty(m.FirstName) + " " + orEmpty(m.LastName)
}

func (h *Handler) registerGroupWrites(r *route.Router, scimToken route.AuthSpec) {
	route.Register(r, route.Route[createGroupReq, scimResponse]{
		Method: http.MethodPost, Path: "/Groups", OperationID: "createScimGroup", Auth: scimToken,
		Handler: func(ctx context.Context, req *createGroupReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			written, err := h.svc.CreateGroup(ctx, actor.OrgID, strings.TrimSpace(*req.Body.DisplayName), membershipIDsOf(req.Body.Members))
			if err != nil {
				return answer(nil, err)
			}
			return answer(writtenGroup(written, func(m models.GroupMember) string { return jsText(m.FirstName) + " " + jsText(m.LastName) }), nil)
		},
	})

	route.Register(r, route.Route[replaceGroupReq, scimResponse]{
		Method: http.MethodPut, Path: "/Groups/{groupId}", OperationID: "replaceScimGroup", Auth: scimToken,
		Handler: func(ctx context.Context, req *replaceGroupReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			written, err := h.svc.ReplaceGroup(ctx, actor.OrgID, strings.TrimSpace(req.GroupID), strings.TrimSpace(*req.Body.DisplayName), membershipIDsOf(req.Body.Members))
			if err != nil {
				return answer(nil, err)
			}
			return answer(writtenGroup(written, displayOrEmpty), nil)
		},
	})

	route.Register(r, route.Route[patchGroupReq, scimResponse]{
		Method: http.MethodPatch, Path: "/Groups/{groupId}", OperationID: "patchScimGroup", Auth: scimToken,
		Handler: func(ctx context.Context, req *patchGroupReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			operations, err := toPatchOperations(req.Body.Operations)
			if err != nil {
				return nil, err
			}
			written, err := h.svc.PatchGroup(ctx, actor.OrgID, strings.TrimSpace(req.GroupID), operations)
			if err != nil {
				return answer(nil, err)
			}
			return answer(writtenGroup(written, displayOrEmpty), nil)
		},
	})
}
