package handler

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Not the Authorization header: the auth middleware reads that as an Infisical token and refuses anything else.
const jobTokenHeader = "x-infisical-iac-job-token"

const (
	// Under the 60 seconds most proxies allow an idle request.
	claimWait = 25 * time.Second
	claimPoll = time.Second
	// Base64 of a plan file and its JSON, each allowed up to the plan limit.
	planBodyLimit = (models.PlanMaxBytes*4+2)/3 + 1024*1024
)

var base64Text = regexp.MustCompile(`^[A-Za-z0-9+/]*={0,2}$`)

type (
	jobReq struct {
		Token string `header:"x-infisical-iac-job-token"`
	}
	claimRes struct {
		Job *ClaimedJob `json:"job" doc:"The job claimed, or null when none was waiting."`
	}
	ClaimedJob struct {
		Token string  `json:"token"`
		Spec  JobSpec `json:"spec"`
	}
	JobSpec struct {
		JobID               string            `json:"jobId"`
		RunID               string            `json:"runId"`
		ProjectID           string            `json:"projectId"`
		StackID             string            `json:"stackId"`
		Type                models.RunJobType `json:"type"`
		IsSpeculative       bool              `json:"isSpeculative"`
		IsDestroy           bool              `json:"isDestroy"`
		Engine              models.Engine     `json:"engine"`
		EngineVersion       string            `json:"engineVersion"`
		CustomImage         *string           `json:"customImage"`
		CustomCommand       *string           `json:"customCommand"`
		WorkingDirectory    string            `json:"workingDirectory"`
		LeaseSeconds        int               `json:"leaseSeconds"`
		MaxDurationSeconds  int               `json:"maxDurationSeconds"`
		SupportsColoredLogs bool              `json:"supportsColoredLogs"`
	}
	cancelRequestedRes struct {
		CancelRequested bool `json:"cancelRequested"`
	}
	sourceRes struct {
		URL string `json:"url"`
	}
	JobVariable struct {
		Key         string                  `json:"key"`
		Value       string                  `json:"value"`
		Category    models.VariableCategory `json:"category"`
		IsSensitive bool                    `json:"isSensitive"`
		IsHcl       bool                    `json:"isHcl"`
	}
	jobVariablesRes struct {
		Variables []JobVariable `json:"variables"`
	}
	messageRes struct {
		Message string `json:"message"`
	}
	uploadPlanReq struct {
		Token string `header:"x-infisical-iac-job-token"`
		Body  struct {
			PlanFile *string `json:"planFile" validate:"required"`
			PlanJSON *string `json:"planJson" validate:"required"`
		}
	}
	reportResultReq struct {
		Token string `header:"x-infisical-iac-job-token"`
		Body  struct {
			ExitCode     *int    `json:"exitCode" validate:"required,min=-1,max=255"`
			ErrorMessage *string `json:"errorMessage,omitempty"`
		}
	}
	lockStateReq struct {
		Token string `header:"x-infisical-iac-job-token"`
		// The engine's lock info. Only ID is read; the rest is kept to show whoever is refused.
		Body map[string]any
	}
	writeStateReq struct {
		Token string  `header:"x-infisical-iac-job-token"`
		ID    *string `query:"ID"`
	}
	binaryRes struct {
		contentType string
		body        []byte
	}
	// jobStateRes is the state, or a 404 when there is none: the engine's http backend reads 404 as "no state yet".
	jobStateRes struct {
		state []byte
	}
	// lockStateRes answers 423 with the holder's lock info, which is what the engine's http backend expects.
	lockStateRes struct {
		Message string `json:"message"`
		held    *models.EngineLock
	}
)

func (r *jobReq) token() (string, error) { return jobToken(r.Token) }

func jobToken(token string) (string, error) {
	if token == "" {
		return "", errutil.Unauthorized("Missing job token")
	}
	return token, nil
}

func writeJSON(w http.ResponseWriter, status int, body any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, err = w.Write(raw)
	return err
}

func (b *binaryRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", b.contentType)
	_, err := w.Write(b.body)
	return err
}

func (s *jobStateRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	if s.state == nil {
		return writeJSON(w, http.StatusNotFound, messageRes{Message: "This project has no state yet"})
	}
	w.Header().Set("Content-Type", "application/json")
	_, err := w.Write(s.state)
	return err
}

func (l *lockStateRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	if l.held == nil {
		return writeJSON(w, http.StatusOK, messageRes{Message: l.Message})
	}
	info := l.held.Info
	if info == nil {
		info = map[string]any{}
	}
	return writeJSON(w, http.StatusLocked, info)
}

func toClaimedJob(job *service.ClaimedJob) *ClaimedJob {
	spec := job.Spec
	return &ClaimedJob{Token: job.Token, Spec: JobSpec{
		JobID: spec.JobID, RunID: spec.RunID, ProjectID: spec.ProjectID, StackID: spec.StackID, Type: spec.Type,
		IsSpeculative: spec.IsSpeculative, IsDestroy: spec.IsDestroy, Engine: spec.Engine, EngineVersion: spec.EngineVersion,
		CustomImage: spec.CustomImage, CustomCommand: spec.CustomCommand, WorkingDirectory: spec.WorkingDir,
		LeaseSeconds: spec.LeaseSeconds, MaxDurationSeconds: spec.MaxDurationSeconds, SupportsColoredLogs: spec.SupportsColoredLogs,
	}}
}

// requireActiveJob refuses a request whose job token names no running job before its body is read, so a large upload
// is only read for a running job.
func (h *Handler) requireActiveJob(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, err := jobToken(r.Header.Get(jobTokenHeader))
		if err == nil {
			err = h.svc.AssertActiveJob(r.Context(), token)
		}
		if err != nil {
			h.writeError(w, r, err)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// readBinaryBody reads an application/octet-stream body of at most limit bytes.
func readBinaryBody(ctx context.Context, limit int64) ([]byte, error) {
	r := route.Request(ctx)
	if contentType := r.Header.Get("Content-Type"); contentType != "" {
		mediaType, _, err := mime.ParseMediaType(contentType)
		if err != nil || mediaType != "application/octet-stream" {
			return nil, errutil.UnsupportedMediaType("Unsupported Media Type: %s", contentType)
		}
	}
	raw, err := io.ReadAll(http.MaxBytesReader(route.ResponseWriter(ctx), r.Body, limit))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return nil, errutil.PayloadTooLarge("Request body is too large")
		}
		return nil, errutil.BadRequest("Failed to read request body").WithErr(err)
	}
	return raw, nil
}

// decodeBase64 decodes like Node's Buffer.from(text, "base64"), which ignores padding and a trailing partial group.
func decodeBase64(text string) []byte {
	text = strings.TrimRight(text, "=")
	if len(text)%4 == 1 {
		text = text[:len(text)-1]
	}
	decoded, err := base64.RawStdEncoding.DecodeString(text)
	if err != nil {
		return nil
	}
	return decoded
}

func checkBase64(c *fieldCheck, value *string, field string) {
	if value == nil {
		return
	}
	if jsLen(*value) > planBodyLimit {
		c.issues = append(c.issues, errutil.TooBig(errutil.SizeString, planBodyLimit, "", field))
	}
	if !base64Text.MatchString(*value) {
		c.issues = append(c.issues, errutil.Issue{Code: "invalid_string", Validation: "regex", Message: "Must be base64", Path: []any{field}})
	}
}

func engineLockID(value any, field string) (string, error) {
	var c fieldCheck
	if value == nil {
		return "", errutil.Issues(errutil.Required("string", field))
	}
	text, ok := value.(string)
	if !ok {
		raw, _ := json.Marshal(value)
		return "", errutil.Issues(errutil.InvalidType("string", receivedType(raw), field))
	}
	trimmed := c.text(&text, field, 1, 128)
	return *trimmed, c.err()
}

// RegisterExecutor registers the routes under /api/v1/iac/executor. `/jobs/claim` is called by a gateway with its own
// credentials; everything under `/job` is called from inside a run with that job's token and reaches only that job.
func (h *Handler) RegisterExecutor(r *route.Router) {
	route.Register(r, route.Route[route.Empty, claimRes]{
		Method: http.MethodPost, Path: "/jobs/claim", OperationID: "claimIacJob", Tags: iacTags,
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeIdentityAccessToken, auth.AuthModeGatewayAccessToken),
		Handler: func(ctx context.Context, _ *route.Empty) (*claimRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			gatewayID, err := h.svc.ResolveExecutorScope(ctx, actor)
			if err != nil {
				return nil, err
			}
			return h.claimWithin(ctx, gatewayID, time.Now().Add(claimWait))
		},
	})

	route.Register(r, route.Route[jobReq, cancelRequestedRes]{
		Method: http.MethodPost, Path: "/job/heartbeat", OperationID: "heartbeatIacJob", Tags: iacTags,
		RateLimit: ratelimit.IacJobProgressLimit,
		Handler: func(ctx context.Context, req *jobReq) (*cancelRequestedRes, error) {
			token, err := req.token()
			if err != nil {
				return nil, err
			}
			cancelRequested, err := h.svc.Heartbeat(ctx, token)
			if err != nil {
				return nil, err
			}
			return &cancelRequestedRes{CancelRequested: cancelRequested}, nil
		},
	})

	route.Register(r, route.Route[jobReq, sourceRes]{
		Method: http.MethodGet, Path: "/job/source", OperationID: "getIacJobSource", Tags: iacTags, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *jobReq) (*sourceRes, error) {
			token, err := req.token()
			if err != nil {
				return nil, err
			}
			url, err := h.svc.JobSourceURL(ctx, token)
			if err != nil {
				return nil, err
			}
			return &sourceRes{URL: url}, nil
		},
	})

	route.Register(r, route.Route[jobReq, jobVariablesRes]{
		Method: http.MethodGet, Path: "/job/variables", OperationID: "listIacJobVariables", Tags: iacTags, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *jobReq) (*jobVariablesRes, error) {
			token, err := req.token()
			if err != nil {
				return nil, err
			}
			variables, err := h.svc.JobVariables(ctx, token)
			if err != nil {
				return nil, err
			}
			res := &jobVariablesRes{Variables: make([]JobVariable, 0, len(variables))}
			for _, v := range variables {
				res.Variables = append(res.Variables, JobVariable{Key: v.Key, Value: v.Value, Category: v.Category, IsSensitive: v.IsSensitive, IsHcl: v.IsHcl})
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[uploadPlanReq, messageRes]{
		Method: http.MethodPut, Path: "/job/plan", OperationID: "uploadIacJobPlan", Tags: iacTags, RateLimit: route.WriteLimit,
		MaxBodyBytes: planBodyLimit, Middleware: []func(http.Handler) http.Handler{h.requireActiveJob},
		Validate: func(_ context.Context, req *uploadPlanReq) error {
			var c fieldCheck
			checkBase64(&c, req.Body.PlanFile, "planFile")
			checkBase64(&c, req.Body.PlanJSON, "planJson")
			return c.err()
		},
		Handler: func(ctx context.Context, req *uploadPlanReq) (*messageRes, error) {
			token, err := jobToken(req.Token)
			if err != nil {
				return nil, err
			}
			if err := h.svc.UploadPlan(ctx, token, decodeBase64(*req.Body.PlanFile), decodeBase64(*req.Body.PlanJSON)); err != nil {
				return nil, err
			}
			return &messageRes{Message: "Plan saved"}, nil
		},
	})

	route.Register(r, route.Route[jobReq, binaryRes]{
		Method: http.MethodGet, Path: "/job/plan", OperationID: "downloadIacJobPlan", Tags: iacTags, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *jobReq) (*binaryRes, error) {
			token, err := req.token()
			if err != nil {
				return nil, err
			}
			planFile, err := h.svc.PlanFile(ctx, token)
			if err != nil {
				return nil, err
			}
			return &binaryRes{contentType: "application/octet-stream", body: planFile}, nil
		},
	})

	route.Register(r, route.Route[reportResultReq, messageRes]{
		Method: http.MethodPost, Path: "/job/result", OperationID: "reportIacJobResult", Tags: iacTags, RateLimit: route.WriteLimit,
		Validate: func(_ context.Context, req *reportResultReq) error {
			var c fieldCheck
			req.Body.ErrorMessage = c.text(req.Body.ErrorMessage, "errorMessage", 0, 2000)
			return c.err()
		},
		Handler: func(ctx context.Context, req *reportResultReq) (*messageRes, error) {
			token, err := jobToken(req.Token)
			if err != nil {
				return nil, err
			}
			result := service.JobResult{ExitCode: *req.Body.ExitCode}
			if req.Body.ErrorMessage != nil {
				result.ErrorMessage = *req.Body.ErrorMessage
			}
			run, err := h.svc.ReportResult(ctx, token, result)
			if err != nil {
				return nil, err
			}
			h.svc.ReportRun(ctx, run)
			return &messageRes{Message: "Result recorded"}, nil
		},
	})

	route.Register(r, route.Route[jobReq, jobStateRes]{
		Method: http.MethodGet, Path: "/job/state", OperationID: "getIacJobState", Tags: iacTags, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *jobReq) (*jobStateRes, error) {
			token, err := req.token()
			if err != nil {
				return nil, err
			}
			state, err := h.svc.JobState(ctx, token)
			if err != nil {
				return nil, err
			}
			return &jobStateRes{state: state}, nil
		},
	})

	route.Register(r, route.Route[lockStateReq, lockStateRes]{
		Method: http.MethodPost, Path: "/job/state/lock", OperationID: "lockIacJobState", Tags: iacTags, RateLimit: route.WriteLimit,
		Validate: func(_ context.Context, req *lockStateReq) error {
			if req.Body == nil {
				req.Body = map[string]any{}
			}
			id, err := engineLockID(req.Body["ID"], "ID")
			if err != nil {
				return err
			}
			req.Body["ID"] = id
			return nil
		},
		Handler: func(ctx context.Context, req *lockStateReq) (*lockStateRes, error) {
			token, err := jobToken(req.Token)
			if err != nil {
				return nil, err
			}
			held, err := h.svc.LockState(ctx, token, req.Body["ID"].(string), req.Body)
			if err != nil {
				return nil, err
			}
			return &lockStateRes{Message: "Locked", held: held}, nil
		},
	})

	route.Register(r, route.Route[jobReq, messageRes]{
		Method: http.MethodPost, Path: "/job/state/unlock", OperationID: "unlockIacJobState", Tags: iacTags, RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *jobReq) (*messageRes, error) {
			token, err := req.token()
			if err != nil {
				return nil, err
			}
			if err := h.svc.UnlockState(ctx, token); err != nil {
				return nil, err
			}
			return &messageRes{Message: "Unlocked"}, nil
		},
	})

	route.Register(r, route.Route[jobReq, cancelRequestedRes]{
		Method: http.MethodPost, Path: "/job/logs", OperationID: "appendIacJobLogs", Tags: iacTags,
		RateLimit: ratelimit.IacJobProgressLimit, Middleware: []func(http.Handler) http.Handler{h.requireActiveJob},
		Handler: func(ctx context.Context, req *jobReq) (*cancelRequestedRes, error) {
			chunk, err := readBinaryBody(ctx, service.MaxLogChunkBytes)
			if err != nil {
				return nil, err
			}
			cancelRequested, err := h.svc.AppendLogs(ctx, req.Token, chunk)
			if err != nil {
				return nil, err
			}
			return &cancelRequestedRes{CancelRequested: cancelRequested}, nil
		},
	})

	route.Register(r, route.Route[writeStateReq, messageRes]{
		Method: http.MethodPost, Path: "/job/state", OperationID: "writeIacJobState", Tags: iacTags, RateLimit: route.WriteLimit,
		Middleware: []func(http.Handler) http.Handler{h.requireActiveJob},
		Validate: func(_ context.Context, req *writeStateReq) error {
			var c fieldCheck
			req.ID = c.text(req.ID, "ID", 1, 128)
			return c.err()
		},
		Handler: func(ctx context.Context, req *writeStateReq) (*messageRes, error) {
			state, err := readBinaryBody(ctx, models.StateMaxBytes)
			if err != nil {
				return nil, err
			}
			if err := h.svc.WriteState(ctx, req.Token, state, req.ID); err != nil {
				return nil, err
			}
			return &messageRes{Message: "State saved"}, nil
		},
	})
}

// claimWithin polls for a job until one is claimed, the deadline passes or the caller goes away: a long poll.
func (h *Handler) claimWithin(ctx context.Context, gatewayID string, deadline time.Time) (*claimRes, error) {
	for {
		job, err := h.svc.ClaimJobFor(ctx, gatewayID)
		if err != nil {
			return nil, err
		}
		if job != nil {
			return &claimRes{Job: toClaimedJob(job)}, nil
		}
		if !time.Now().Add(claimPoll).Before(deadline) {
			return &claimRes{}, nil
		}
		timer := time.NewTimer(claimPoll)
		select {
		case <-ctx.Done():
			timer.Stop()
			return &claimRes{}, nil
		case <-timer.C:
		}
	}
}
