package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// The routes below are declared so the API surface and its operation IDs match the TS backend, but their behaviour is
// not ported yet: each answers 501.

type (
	runReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		StackID   string `path:"stackId" validate:"uuid"`
		RunID     string `path:"runId" validate:"uuid"`
	}
	stateVersionReq struct {
		ProjectID      string `path:"projectId" validate:"max=64"`
		StackID        string `path:"stackId" validate:"uuid"`
		StateVersionID string `path:"stateVersionId" validate:"uuid"`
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
	notPorted struct{}
)

func notImplemented(operationID string) error {
	return errutil.NotImplemented("The IaC operation %s is not available on this server yet", operationID)
}

func unported[Req any](r *route.Router, method, path, operationID string, limit route.RateLimit, authModes route.AuthSpec) {
	route.Register(r, route.Route[Req, notPorted]{
		Method: method, Path: path, OperationID: operationID, Tags: iacTags, RateLimit: limit, Auth: authModes,
		Handler: func(context.Context, *Req) (*notPorted, error) { return nil, notImplemented(operationID) },
	})
}

func registerUnportedProjectRoutes(r *route.Router) {
	for _, scope := range []struct{ name, path string }{{"Project", "/{projectId}"}, {"Stack", "/{projectId}/stacks/{stackId}"}} {
		if scope.name == "Project" {
			unported[projectReq](r, http.MethodGet, scope.path+"/variables", "listIacProjectVariables", route.ReadLimit, iacAuth)
			unported[projectReq](r, http.MethodPost, scope.path+"/variables", "createIacProjectVariable", route.WriteLimit, iacAuth)
			unported[projectVariableReq](r, http.MethodPatch, scope.path+"/variables/{variableId}", "updateIacProjectVariable", route.WriteLimit, iacAuth)
			unported[projectVariableReq](r, http.MethodDelete, scope.path+"/variables/{variableId}", "deleteIacProjectVariable", route.WriteLimit, iacAuth)
			continue
		}
		unported[stackReq](r, http.MethodGet, scope.path+"/variables", "listIacStackVariables", route.ReadLimit, iacAuth)
		unported[stackReq](r, http.MethodPost, scope.path+"/variables", "createIacStackVariable", route.WriteLimit, iacAuth)
		unported[stackVariableReq](r, http.MethodPatch, scope.path+"/variables/{variableId}", "updateIacStackVariable", route.WriteLimit, iacAuth)
		unported[stackVariableReq](r, http.MethodDelete, scope.path+"/variables/{variableId}", "deleteIacStackVariable", route.WriteLimit, iacAuth)
	}

	runs := "/{projectId}/stacks/{stackId}/runs"
	unported[stackReq](r, http.MethodGet, runs, "listIacRuns", route.ReadLimit, iacAuth)
	unported[stackReq](r, http.MethodPost, runs, "createIacRun", route.WriteLimit, iacAuth)
	unported[runReq](r, http.MethodGet, runs+"/{runId}", "getIacRun", route.ReadLimit, iacAuth)
	for _, action := range []string{"confirm", "discard", "cancel", "retry"} {
		unported[runReq](r, http.MethodPost, runs+"/{runId}/"+action, action+"IacRun", route.WriteLimit, iacAuth)
	}
	unported[runReq](r, http.MethodGet, runs+"/{runId}/logs", "getIacRunLogs", route.ReadLimit, iacAuth)
	unported[runReq](r, http.MethodGet, runs+"/{runId}/plan", "getIacRunPlan", route.ReadLimit, iacAuth)

	stack := "/{projectId}/stacks/{stackId}"
	unported[stackReq](r, http.MethodGet, stack+"/state", "getIacState", route.ReadLimit, iacAuth)
	unported[stackReq](r, http.MethodGet, stack+"/state-versions", "listIacStateVersions", route.ReadLimit, iacAuth)
	unported[stackReq](r, http.MethodPost, stack+"/state-versions", "importIacState", route.WriteLimit, iacAuth)
	unported[stateVersionReq](r, http.MethodGet, stack+"/state-versions/{stateVersionId}", "getIacStateVersion", route.ReadLimit, iacAuth)
	unported[stateVersionReq](r, http.MethodGet, stack+"/state-versions/{stateVersionId}/raw", "downloadIacStateVersion", route.ReadLimit, iacAuth)

	unported[projectReq](r, http.MethodGet, "/{projectId}/vcs-connection", "getIacVcsConnection", route.ReadLimit, iacAuth)
	unported[projectReq](r, http.MethodPut, "/{projectId}/vcs-connection", "saveIacVcsConnection", route.WriteLimit, iacAuth)
	unported[projectReq](r, http.MethodDelete, "/{projectId}/vcs-connection", "deleteIacVcsConnection", route.WriteLimit, iacAuth)
}

// RegisterExecutor registers the routes under /api/v1/iac/executor, which gateways call with a job token.
func RegisterExecutor(r *route.Router) {
	claimAuth := route.Auth(auth.AuthModeIdentityAccessToken, auth.AuthModeGatewayAccessToken)
	unported[route.Empty](r, http.MethodPost, "/jobs/claim", "claimIacJob", route.WriteLimit, claimAuth)
	for _, job := range []struct{ method, path, operationID string }{
		{http.MethodPost, "/job/heartbeat", "heartbeatIacJob"},
		{http.MethodGet, "/job/source", "getIacJobSource"},
		{http.MethodGet, "/job/variables", "listIacJobVariables"},
		{http.MethodPut, "/job/plan", "uploadIacJobPlan"},
		{http.MethodGet, "/job/plan", "downloadIacJobPlan"},
		{http.MethodPost, "/job/result", "reportIacJobResult"},
		{http.MethodGet, "/job/state", "getIacJobState"},
		{http.MethodPost, "/job/state/lock", "lockIacJobState"},
		{http.MethodPost, "/job/state/unlock", "unlockIacJobState"},
		{http.MethodPost, "/job/logs", "appendIacJobLogs"},
		{http.MethodPost, "/job/state", "writeIacJobState"},
	} {
		limit := route.WriteLimit
		if job.method == http.MethodGet {
			limit = route.ReadLimit
		}
		unported[route.Empty](r, job.method, job.path, job.operationID, limit, route.AuthSpec{})
	}
}

// RegisterWebhooks registers the routes under /api/v1/iac/webhooks.
func RegisterWebhooks(r *route.Router) {
	unported[route.Empty](r, http.MethodPost, "/github", "receiveIacGitHubWebhook", route.WriteLimit, route.AuthSpec{})
}
