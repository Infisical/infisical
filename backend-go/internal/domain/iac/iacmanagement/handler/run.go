package handler

import (
	"context"
	"net/http"
	"regexp"
	"slices"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// RunJob is IacRunJobSchema: the token hash and lease stay on the server.
type RunJob struct {
	ID                string              `json:"id"`
	Type              models.RunJobType   `json:"type"`
	Status            models.RunJobStatus `json:"status"`
	GatewayID         *string             `json:"gatewayId"`
	ClaimedAt         *time.Time          `json:"claimedAt"`
	CancelRequestedAt *time.Time          `json:"cancelRequestedAt"`
	FinishedAt        *time.Time          `json:"finishedAt"`
	ExitCode          *int                `json:"exitCode"`
	ErrorMessage      *string             `json:"errorMessage"`
	CreatedAt         time.Time           `json:"createdAt"`
}

func toRunJob(job *models.RunJob) RunJob {
	rec := job.Record()
	return RunJob{
		ID: rec.ID, Type: rec.Type, Status: rec.Status, GatewayID: rec.GatewayID, ClaimedAt: rec.ClaimedAt,
		CancelRequestedAt: rec.CancelRequestedAt, FinishedAt: rec.FinishedAt, ExitCode: rec.ExitCode,
		ErrorMessage: rec.ErrorMessage, CreatedAt: rec.CreatedAt,
	}
}

type (
	runReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		StackID   string `path:"stackId" validate:"uuid"`
		RunID     string `path:"runId" validate:"uuid"`
	}
	listRunsReq struct {
		ProjectID string   `path:"projectId" validate:"max=64"`
		StackID   string   `path:"stackId" validate:"uuid"`
		Offset    int      `query:"offset" default:"0" validate:"min=0,max=100000"`
		Limit     int      `query:"limit" default:"25" validate:"min=1,max=100"`
		Status    []string `query:"status" validate:"max=16,dive,oneof=pending planning needs-confirmation applying applied planned-and-finished errored discarded canceled" enum:"pending,planning,needs-confirmation,applying,applied,planned-and-finished,errored,discarded,canceled"`
	}
	listRunsRes struct {
		Runs       []*Run `json:"runs"`
		TotalCount int    `json:"totalCount"`
	}
	getRunRes struct {
		Run  *Run     `json:"run"`
		Jobs []RunJob `json:"jobs"`
	}
	runLogsReq struct {
		ProjectID string  `path:"projectId" validate:"max=64"`
		StackID   string  `path:"stackId" validate:"uuid"`
		RunID     string  `path:"runId" validate:"uuid"`
		Cursor    *string `query:"cursor"`
	}
	runLogsRes struct {
		Text       string  `json:"text"`
		NextCursor *string `json:"nextCursor"`
		IsComplete bool    `json:"isComplete"`
	}
	// planReview is shaped like the engine's `show -json` output, with sensitive values replaced.
	planReview struct {
		ResourceChanges        []any `json:"resource_changes"`
		ResourceChangesOmitted int   `json:"resource_changes_omitted"`
		OutputChanges          []any `json:"output_changes"`
	}
	runPlanRes struct {
		Plan *planReview `json:"plan"`
	}
)

func (r *runReq) ref() store.StackRef {
	return store.StackRef{ProjectID: r.ProjectID, StackID: r.StackID}
}

func emptyIfNil(items []any) []any {
	if items == nil {
		return []any{}
	}
	return items
}

type runRes struct {
	Run *Run `json:"run"`
}

// registerRunActions declares the actions a user takes on a run; each answers with the run as it now stands.
func (h *Handler) registerRunActions(r *route.Router) {
	actions := []struct {
		name string
		do   func(context.Context, *auth.Identity, store.StackRef, string) (*models.Run, error)
	}{
		{"confirm", h.svc.ConfirmRun},
		{"discard", h.svc.DiscardRun},
		{"cancel", h.svc.CancelRun},
		{"retry", h.svc.RetryRun},
	}
	for _, action := range actions {
		route.Register(r, route.Route[runReq, runRes]{
			Method: http.MethodPost, Path: "/{projectId}/stacks/{stackId}/runs/{runId}/" + action.name,
			OperationID: action.name + "IacRun", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
			Handler: func(ctx context.Context, req *runReq) (*runRes, error) {
				actor, err := auth.IdentityFromContext(ctx)
				if err != nil {
					return nil, err
				}
				run, err := action.do(ctx, actor, req.ref(), req.RunID)
				if err != nil {
					return nil, err
				}
				return &runRes{Run: toRun(run)}, nil
			},
		})
	}
}

func (h *Handler) registerRunReads(r *route.Router) {
	route.Register(r, route.Route[listRunsReq, listRunsRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}/runs",
		OperationID: "listIacRuns", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *listRunsReq) (*listRunsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			statuses := make([]models.RunStatus, len(req.Status))
			for i, status := range req.Status {
				statuses[i] = models.RunStatus(status)
			}
			runs, total, err := h.svc.ListRuns(ctx, actor, store.RunListInput{
				StackRef: store.StackRef{ProjectID: req.ProjectID, StackID: req.StackID},
				Statuses: statuses, Limit: req.Limit, Offset: req.Offset,
			})
			if err != nil {
				return nil, err
			}
			res := &listRunsRes{Runs: make([]*Run, len(runs)), TotalCount: total}
			for i, run := range runs {
				res.Runs[i] = toRun(run)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[runReq, getRunRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}/runs/{runId}",
		OperationID: "getIacRun", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *runReq) (*getRunRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			run, jobs, err := h.svc.GetRun(ctx, actor, req.ref(), req.RunID)
			if err != nil {
				return nil, err
			}
			res := &getRunRes{Run: toRun(run), Jobs: make([]RunJob, len(jobs))}
			for i, job := range jobs {
				res.Jobs[i] = toRunJob(job)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[runLogsReq, runLogsRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}/runs/{runId}/logs",
		OperationID: "getIacRunLogs", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Validate: func(_ context.Context, req *runLogsReq) error {
			if req.Cursor != nil && !logCursor.MatchString(*req.Cursor) {
				return errutil.Issues(errutil.Issue{Code: "invalid_string", Validation: "regex", Message: "Invalid", Path: []any{"cursor"}})
			}
			return nil
		},
		Handler: func(ctx context.Context, req *runLogsReq) (*runLogsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			logs, err := h.svc.RunLogs(ctx, actor, store.StackRef{ProjectID: req.ProjectID, StackID: req.StackID}, req.RunID, req.Cursor)
			if err != nil {
				return nil, err
			}
			return &runLogsRes{Text: logs.Text, NextCursor: logs.NextCursor, IsComplete: logs.IsComplete}, nil
		},
	})

	route.Register(r, route.Route[runReq, runPlanRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}/runs/{runId}/plan",
		OperationID: "getIacRunPlan", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *runReq) (*runPlanRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			review, err := h.svc.RunPlanReview(ctx, actor, req.ref(), req.RunID)
			if err != nil || review == nil {
				return &runPlanRes{}, err
			}
			return &runPlanRes{Plan: &planReview{
				ResourceChanges:        emptyIfNil(review.ResourceChanges),
				ResourceChangesOmitted: review.ResourceChangesOmitted,
				OutputChanges:          emptyIfNil(review.OutputChanges),
			}}, nil
		},
	})
}

var logCursor = regexp.MustCompile(`^\d{1,19}$`)

var runKinds = []string{string(models.RunKindPlanAndApply), string(models.RunKindSpeculative), string(models.RunKindDestroy)}

type createRunReq struct {
	ProjectID string `path:"projectId" validate:"max=64"`
	StackID   string `path:"stackId" validate:"uuid"`
	Body      struct {
		Kind    *string `json:"kind,omitempty" enum:"plan-and-apply,speculative,destroy"`
		Message *string `json:"message,omitempty"`
		Branch  *string `json:"branch,omitempty"`
	}
}

func (h *Handler) registerRunCreate(r *route.Router) {
	route.Register(r, route.Route[createRunReq, runRes]{
		Method: http.MethodPost, Path: "/{projectId}/stacks/{stackId}/runs",
		OperationID: "createIacRun", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Validate: func(_ context.Context, req *createRunReq) error {
			var c fieldCheck
			if req.Body.Kind != nil && !slices.Contains(runKinds, *req.Body.Kind) {
				c.issues = append(c.issues, errutil.InvalidEnum(runKinds, *req.Body.Kind, "kind"))
			}
			req.Body.Message = c.text(req.Body.Message, "message", 0, 512)
			req.Body.Branch = c.text(req.Body.Branch, "branch", 1, 255)
			return c.err()
		},
		Handler: func(ctx context.Context, req *createRunReq) (*runRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			kind := models.RunKindPlanAndApply
			if req.Body.Kind != nil {
				kind = models.RunKind(*req.Body.Kind)
			}
			message := ""
			if req.Body.Message != nil {
				message = *req.Body.Message
			}
			ref := store.StackRef{ProjectID: req.ProjectID, StackID: req.StackID}
			run, err := h.svc.StartRun(ctx, actor, ref, kind, message, req.Body.Branch)
			if err != nil {
				return nil, err
			}
			return &runRes{Run: toRun(run)}, nil
		},
	})
}
