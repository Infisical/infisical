package handler

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type ociVaultsReq struct {
	ConnectionID    string  `path:"connectionId" validate:"uuid"`
	CompartmentOCID *string `query:"compartmentOcid"`
}

type ociVaultKeysReq struct {
	ConnectionID    string  `path:"connectionId" validate:"uuid"`
	CompartmentOCID *string `query:"compartmentOcid"`
	VaultOCID       *string `query:"vaultOcid"`
}

type ociDisplayResource struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
}

func ociDisplayResources(resources []service.OCIResource) *[]ociDisplayResource {
	result := make([]ociDisplayResource, 0, len(resources))
	for _, resource := range resources {
		result = append(result, ociDisplayResource(resource))
	}
	return &result
}

func ociLookup[Req, Res any](r *route.Router, path, operationID string, list func(context.Context, *auth.Identity, *Req) (*Res, error)) {
	rt := lookupRoute(path, operationID, sessionAuth(), list)
	rt.Hidden = true
	route.Register(r, rt)
}

func appendOCIDQueryIssue(issues []errutil.Issue, value *string, field, message string) []errutil.Issue {
	if value == nil {
		return append(issues, errutil.Issue{Code: "invalid_type", Message: "Required", Path: []any{field}})
	}
	if *value == "" {
		return append(issues, errutil.Issue{Code: "too_small", Message: message, Path: []any{field}})
	}
	return issues
}

// The TS lookup routes do not declare operation IDs.
func (h *Handler) registerOCI(r *route.Router) {
	ociLookup(r, "/{connectionId}/compartments", "listOCICompartments",
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]idName, error) {
			items, err := h.lookups.ListOCICompartments(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			compartments := make([]idName, 0, len(items))
			for _, item := range items {
				compartments = append(compartments, idName(item))
			}
			return &compartments, nil
		})
	ociLookup(r, "/{connectionId}/vaults", "listOCIVaults",
		func(ctx context.Context, actor *auth.Identity, req *ociVaultsReq) (*[]ociDisplayResource, error) {
			if issues := appendOCIDQueryIssue(nil, req.CompartmentOCID, "compartmentOcid", "Compartment OCID required"); len(issues) > 0 {
				return nil, &errutil.ValidationError{Issues: issues}
			}
			items, err := h.lookups.ListOCIVaults(ctx, actor, connectionID(req.ConnectionID), *req.CompartmentOCID)
			if err != nil {
				return nil, err
			}
			return ociDisplayResources(items), nil
		})
	ociLookup(r, "/{connectionId}/vault-keys", "listOCIVaultKeys",
		func(ctx context.Context, actor *auth.Identity, req *ociVaultKeysReq) (*[]ociDisplayResource, error) {
			issues := appendOCIDQueryIssue(nil, req.CompartmentOCID, "compartmentOcid", "Compartment OCID required")
			issues = appendOCIDQueryIssue(issues, req.VaultOCID, "vaultOcid", "Vault OCID required")
			if len(issues) > 0 {
				return nil, &errutil.ValidationError{Issues: issues}
			}
			items, err := h.lookups.ListOCIVaultKeys(ctx, actor, connectionID(req.ConnectionID), *req.CompartmentOCID, *req.VaultOCID)
			if err != nil {
				return nil, err
			}
			return ociDisplayResources(items), nil
		})
}
