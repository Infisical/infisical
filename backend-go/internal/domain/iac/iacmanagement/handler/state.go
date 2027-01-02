package handler

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// StateVersion is IacStateVersionSchema.
type StateVersion struct {
	ID              string    `json:"id"`
	ProjectID       string    `json:"projectId"`
	StackID         string    `json:"stackId"`
	Version         int       `json:"version"`
	RunID           *string   `json:"runId"`
	CreatedByUserID *string   `json:"createdByUserId"`
	Checksum        string    `json:"checksum"`
	Lineage         string    `json:"lineage"`
	ResourceCount   int       `json:"resourceCount"`
	SizeBytes       int       `json:"sizeBytes"`
	CreatedAt       time.Time `json:"createdAt"`
}

func toStateVersion(v *models.StateVersionRecord) StateVersion {
	return StateVersion{
		ID: v.ID, ProjectID: v.ProjectID, StackID: v.StackID, Version: v.Version, RunID: v.RunID,
		CreatedByUserID: v.CreatedByUserID, Checksum: v.Checksum, Lineage: v.Lineage, ResourceCount: v.ResourceCount,
		SizeBytes: v.SizeBytes, CreatedAt: v.CreatedAt,
	}
}

// StateSummary is IacStateSummarySchema.
type StateSummary struct {
	Version   StateVersion           `json:"version"`
	Resources []models.StateResource `json:"resources"`
	Outputs   []models.StateOutput   `json:"outputs"`
}

func toStateSummary(s *service.StateSummary) *StateSummary {
	out := &StateSummary{Version: toStateVersion(s.Version), Resources: s.Resources, Outputs: s.Outputs}
	if out.Resources == nil {
		out.Resources = []models.StateResource{}
	}
	if out.Outputs == nil {
		out.Outputs = []models.StateOutput{}
	}
	return out
}

type (
	stateRes struct {
		State *StateSummary `json:"state"`
	}
	listStateVersionsReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		StackID   string `path:"stackId" validate:"uuid"`
		Offset    int    `query:"offset" default:"0" validate:"min=0,max=100000"`
		Limit     int    `query:"limit" default:"25" validate:"min=1,max=100"`
	}
	listStateVersionsRes struct {
		Versions              []StateVersion `json:"versions"`
		TotalCount            int            `json:"totalCount"`
		CurrentStateVersionID *string        `json:"currentStateVersionId"`
	}
	stateVersionReq struct {
		ProjectID      string `path:"projectId" validate:"max=64"`
		StackID        string `path:"stackId" validate:"uuid"`
		StateVersionID string `path:"stateVersionId" validate:"uuid"`
	}
	rawStateRes struct {
		version int
		state   []byte
	}
)

func (r *rawStateRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="state-v%d.tfstate"`, r.version))
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(r.state)
	return err
}

func (r stateVersionReq) ref() store.StackRef {
	return store.StackRef{ProjectID: r.ProjectID, StackID: r.StackID}
}

func (h *Handler) registerState(r *route.Router) {
	route.Register(r, route.Route[stackReq, stateRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}/state",
		OperationID: "getIacState", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *stackReq) (*stateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			state, err := h.svc.CurrentState(ctx, actor, req.ref())
			if err != nil || state == nil {
				return &stateRes{}, err
			}
			return &stateRes{State: toStateSummary(state)}, nil
		},
	})

	route.Register(r, route.Route[listStateVersionsReq, listStateVersionsRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}/state-versions",
		OperationID: "listIacStateVersions", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *listStateVersionsReq) (*listStateVersionsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			page, err := h.svc.ListStateVersions(ctx, actor, store.StackRef{ProjectID: req.ProjectID, StackID: req.StackID}, req.Limit, req.Offset)
			if err != nil {
				return nil, err
			}
			res := &listStateVersionsRes{Versions: make([]StateVersion, len(page.Versions)), TotalCount: page.TotalCount,
				CurrentStateVersionID: page.CurrentStateVersionID}
			for i := range page.Versions {
				res.Versions[i] = toStateVersion(&page.Versions[i])
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[stateVersionReq, stateRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}/state-versions/{stateVersionId}",
		OperationID: "getIacStateVersion", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *stateVersionReq) (*stateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			state, err := h.svc.StateVersion(ctx, actor, req.ref(), req.StateVersionID)
			if err != nil {
				return nil, err
			}
			return &stateRes{State: toStateSummary(state)}, nil
		},
	})

	route.Register(r, route.Route[stateVersionReq, rawStateRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}/state-versions/{stateVersionId}/raw",
		OperationID: "downloadIacStateVersion", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *stateVersionReq) (*rawStateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			version, state, err := h.svc.RawState(ctx, actor, req.ref(), req.StateVersionID)
			if err != nil {
				return nil, err
			}
			return &rawStateRes{version: version.Version, state: state}, nil
		},
	})
}
