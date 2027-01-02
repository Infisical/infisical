package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Variable is IacVariableSchema.
type Variable struct {
	ID          string                  `json:"id"`
	ProjectID   string                  `json:"projectId"`
	StackID     *string                 `json:"stackId"`
	Key         string                  `json:"key"`
	Category    models.VariableCategory `json:"category"`
	Value       *string                 `json:"value"`
	IsSensitive bool                    `json:"isSensitive"`
	IsHcl       bool                    `json:"isHcl"`
	Description string                  `json:"description"`
	UpdatedAt   time.Time               `json:"updatedAt"`
}

func toVariable(v *models.Variable, value *string) Variable {
	rec := v.Record()
	return Variable{
		ID: rec.ID, ProjectID: rec.ProjectID, StackID: rec.StackID, Key: rec.Key, Category: rec.Category, Value: value,
		IsSensitive: rec.IsSensitive, IsHcl: rec.IsHcl, Description: rec.Description, UpdatedAt: rec.UpdatedAt,
	}
}

var variableCategories = []string{string(models.VariableCategoryTerraform), string(models.VariableCategoryEnvironment)}

type createVariableBody struct {
	Key         string  `json:"key" validate:"required"`
	Category    string  `json:"category" validate:"required" enum:"terraform,env"`
	Value       *string `json:"value" validate:"required"`
	IsSensitive bool    `json:"isSensitive"`
	IsHcl       bool    `json:"isHcl"`
	Description string  `json:"description"`
}

func (b *createVariableBody) input(scope store.VariableScope) (service.NewVariableInput, error) {
	var c fieldCheck
	key := c.text(&b.Key, "key", 1, 255)
	checkCategory(&c, &b.Category)
	checkValue(&c, b.Value)
	description := c.text(&b.Description, "description", 0, 512)
	if err := c.err(); err != nil {
		return service.NewVariableInput{}, err
	}
	return service.NewVariableInput{Scope: scope, Value: *b.Value, Attributes: models.VariableAttributes{
		Key: *key, Category: models.VariableCategory(b.Category), IsSensitive: b.IsSensitive, IsHcl: b.IsHcl,
		Description: *description,
	}}, nil
}

type updateVariableBody struct {
	Key         *string `json:"key,omitempty"`
	Category    *string `json:"category,omitempty" enum:"terraform,env"`
	Value       *string `json:"value,omitempty"`
	IsSensitive *bool   `json:"isSensitive,omitempty"`
	IsHcl       *bool   `json:"isHcl,omitempty"`
	Description *string `json:"description,omitempty"`
}

func (b *updateVariableBody) update() (service.VariableUpdate, error) {
	var c fieldCheck
	update := service.VariableUpdate{Key: c.text(b.Key, "key", 1, 255), Value: b.Value, IsSensitive: b.IsSensitive, IsHcl: b.IsHcl}
	if b.Category != nil {
		checkCategory(&c, b.Category)
		category := models.VariableCategory(*b.Category)
		update.Category = &category
	}
	checkValue(&c, b.Value)
	update.Description = c.text(b.Description, "description", 0, 512)
	return update, c.err()
}

func checkCategory(c *fieldCheck, category *string) {
	if !containsString(variableCategories, *category) {
		c.issues = append(c.issues, errutil.InvalidEnum(variableCategories, *category, "category"))
	}
}

// The value is not trimmed: whitespace in a value is the user's.
func checkValue(c *fieldCheck, value *string) {
	if value != nil && jsLen(*value) > models.VariableMaxValueBytes {
		c.issues = append(c.issues, errutil.TooBig(errutil.SizeString, models.VariableMaxValueBytes, "", "value"))
	}
}

type (
	variablesRes struct {
		Variables []Variable `json:"variables"`
	}
	variableRes struct {
		Variable Variable `json:"variable"`
	}
	projectVariableReq struct {
		ProjectID  string `path:"projectId" validate:"max=64"`
		VariableID string `path:"variableId" validate:"uuid"`
	}
	stackVariableReq struct {
		ProjectID  string `path:"projectId" validate:"max=64"`
		StackID    string `path:"stackId" validate:"uuid"`
		VariableID string `path:"variableId" validate:"uuid"`
	}
	createProjectVariableReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		Body      createVariableBody
	}
	createStackVariableReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		StackID   string `path:"stackId" validate:"uuid"`
		Body      createVariableBody
	}
	updateProjectVariableReq struct {
		ProjectID  string `path:"projectId" validate:"max=64"`
		VariableID string `path:"variableId" validate:"uuid"`
		Body       updateVariableBody
	}
	updateStackVariableReq struct {
		ProjectID  string `path:"projectId" validate:"max=64"`
		StackID    string `path:"stackId" validate:"uuid"`
		VariableID string `path:"variableId" validate:"uuid"`
		Body       updateVariableBody
	}
)

func projectScope(projectID string) store.VariableScope {
	return store.VariableScope{ProjectID: projectID}
}

func stackScope(projectID, stackID string) store.VariableScope {
	return store.VariableScope{ProjectID: projectID, StackID: &stackID}
}

// registerVariables declares a project's own variables and each stack's: the same resource at two addresses.
func (h *Handler) registerVariables(r *route.Router) {
	route.Register(r, route.Route[projectReq, variablesRes]{
		Method: http.MethodGet, Path: "/{projectId}/variables",
		OperationID: "listIacVariables", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *projectReq) (*variablesRes, error) {
			return h.listVariables(ctx, projectScope(req.ProjectID))
		},
	})
	route.Register(r, route.Route[stackReq, variablesRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}/variables",
		OperationID: "listIacStackVariables", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *stackReq) (*variablesRes, error) {
			return h.listVariables(ctx, stackScope(req.ProjectID, req.StackID))
		},
	})

	route.Register(r, route.Route[createProjectVariableReq, variableRes]{
		Method: http.MethodPost, Path: "/{projectId}/variables",
		OperationID: "createIacVariable", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *createProjectVariableReq) (*variableRes, error) {
			return h.createVariable(ctx, projectScope(req.ProjectID), &req.Body)
		},
	})
	route.Register(r, route.Route[createStackVariableReq, variableRes]{
		Method: http.MethodPost, Path: "/{projectId}/stacks/{stackId}/variables",
		OperationID: "createIacStackVariable", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *createStackVariableReq) (*variableRes, error) {
			return h.createVariable(ctx, stackScope(req.ProjectID, req.StackID), &req.Body)
		},
	})

	route.Register(r, route.Route[updateProjectVariableReq, variableRes]{
		Method: http.MethodPatch, Path: "/{projectId}/variables/{variableId}",
		OperationID: "updateIacVariable", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *updateProjectVariableReq) (*variableRes, error) {
			return h.updateVariable(ctx, projectScope(req.ProjectID), req.VariableID, &req.Body)
		},
	})
	route.Register(r, route.Route[updateStackVariableReq, variableRes]{
		Method: http.MethodPatch, Path: "/{projectId}/stacks/{stackId}/variables/{variableId}",
		OperationID: "updateIacStackVariable", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *updateStackVariableReq) (*variableRes, error) {
			return h.updateVariable(ctx, stackScope(req.ProjectID, req.StackID), req.VariableID, &req.Body)
		},
	})

	route.Register(r, route.Route[projectVariableReq, variableRes]{
		Method: http.MethodDelete, Path: "/{projectId}/variables/{variableId}",
		OperationID: "deleteIacVariable", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *projectVariableReq) (*variableRes, error) {
			return h.deleteVariable(ctx, projectScope(req.ProjectID), req.VariableID)
		},
	})
	route.Register(r, route.Route[stackVariableReq, variableRes]{
		Method: http.MethodDelete, Path: "/{projectId}/stacks/{stackId}/variables/{variableId}",
		OperationID: "deleteIacStackVariable", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *stackVariableReq) (*variableRes, error) {
			return h.deleteVariable(ctx, stackScope(req.ProjectID, req.StackID), req.VariableID)
		},
	})
}

func (h *Handler) listVariables(ctx context.Context, scope store.VariableScope) (*variablesRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	views, err := h.svc.ListVariables(ctx, actor, scope)
	if err != nil {
		return nil, err
	}
	res := &variablesRes{Variables: make([]Variable, len(views))}
	for i, view := range views {
		res.Variables[i] = toVariable(view.Variable, view.Value)
	}
	return res, nil
}

func (h *Handler) createVariable(ctx context.Context, scope store.VariableScope, body *createVariableBody) (*variableRes, error) {
	in, err := body.input(scope)
	if err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	view, err := h.svc.CreateVariable(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	return &variableRes{Variable: toVariable(view.Variable, view.Value)}, nil
}

func (h *Handler) updateVariable(ctx context.Context, scope store.VariableScope, variableID string, body *updateVariableBody) (*variableRes, error) {
	update, err := body.update()
	if err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	view, err := h.svc.UpdateVariable(ctx, actor, scope, variableID, update)
	if err != nil {
		return nil, err
	}
	return &variableRes{Variable: toVariable(view.Variable, view.Value)}, nil
}

func (h *Handler) deleteVariable(ctx context.Context, scope store.VariableScope, variableID string) (*variableRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	variable, err := h.svc.DeleteVariable(ctx, actor, scope, variableID)
	if err != nil {
		return nil, err
	}
	return &variableRes{Variable: toVariable(variable, nil)}, nil
}
