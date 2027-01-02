package handler

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	// GitHub's own cap on a delivery. A smaller limit would refuse a large push GitHub signed, and GitHub does not
	// redeliver.
	webhookBodyLimit = 25 * 1024 * 1024
	// Nothing proves who sent a body until all of it is read, so this bounds what unsigned bodies can hold in memory
	// at once on one instance.
	webhookBodiesInFlightLimit = 64 * 1024 * 1024
	// GitHub gives up on a delivery after 10 seconds, so a body still arriving then is not GitHub's.
	webhookBodyTimeout = 10 * time.Second
)

var webhookSignature = regexp.MustCompile(`^sha256=[0-9a-f]{64}$`)

type (
	webhookReq struct {
		Signature string `header:"X-Hub-Signature-256"`
		Event     string `header:"X-GitHub-Event"`
	}
	// webhookRes is the runs a delivery started, or a refusal GitHub can act on (411, or 503 with Retry-After).
	webhookRes struct {
		RunIDs  []string `json:"runIds"`
		refusal *webhookRefusal
	}
	webhookRefusal struct {
		status     int
		message    string
		retryAfter string
	}
)

func (res *webhookRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	if res.refusal == nil {
		return writeJSON(w, http.StatusOK, struct {
			RunIDs []string `json:"runIds"`
		}{res.RunIDs})
	}
	if res.refusal.retryAfter != "" {
		w.Header().Set("Retry-After", res.refusal.retryAfter)
	}
	return writeJSON(w, res.refusal.status, messageRes{Message: res.refusal.message})
}

// webhookBodies counts the bytes of webhook bodies being read on this instance.
type webhookBodies struct{ inFlight atomic.Int64 }

func (b *webhookBodies) reserve(bytes int64) bool {
	if b.inFlight.Add(bytes) > webhookBodiesInFlightLimit {
		b.inFlight.Add(-bytes)
		return false
	}
	return true
}

func (b *webhookBodies) release(bytes int64) { b.inFlight.Add(-bytes) }

// RegisterWebhooks registers the routes under /api/v1/iac/webhooks. They are unauthenticated: the signature over the
// raw body is the credential, and everything that can be decided without the body is decided before it is read.
func (h *Handler) RegisterWebhooks(r *route.Router) {
	route.Register(r, route.Route[webhookReq, webhookRes]{
		Method: http.MethodPost, Path: "/github", OperationID: "receiveIacGitHubWebhook", Tags: iacTags,
		RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *webhookReq) (*webhookRes, error) {
			if !webhookSignature.MatchString(req.Signature) {
				return nil, errutil.Unauthorized("Invalid webhook signature")
			}
			if !models.IsGitHubEventThatStartsRuns(req.Event) {
				return &webhookRes{RunIDs: []string{}}, nil
			}
			body, refusal, err := h.readWebhookBody(ctx)
			if err != nil || refusal != nil {
				return &webhookRes{refusal: refusal}, err
			}
			runIDs, err := h.receiveWebhook(ctx, req, body)
			if err != nil {
				return nil, err
			}
			return &webhookRes{RunIDs: runIDs}, nil
		},
	})
}

func (h *Handler) readWebhookBody(ctx context.Context) ([]byte, *webhookRefusal, error) {
	r := route.Request(ctx)
	declared, err := strconv.ParseInt(r.Header.Get("Content-Length"), 10, 64)
	if err != nil || declared < 0 {
		return nil, &webhookRefusal{status: http.StatusLengthRequired, message: "A webhook delivery must declare its Content-Length"}, nil
	}
	if declared > webhookBodyLimit {
		return nil, nil, errutil.PayloadTooLarge("Request body is too large")
	}
	if !h.webhookBodies.reserve(declared) {
		return nil, &webhookRefusal{
			status:     http.StatusServiceUnavailable,
			message:    "Too many webhook deliveries are arriving at once. Redeliver this one from the GitHub App.",
			retryAfter: "10",
		}, nil
	}
	defer h.webhookBodies.release(declared)

	if contentType := r.Header.Get("Content-Type"); contentType != "" {
		mediaType, _, err := mime.ParseMediaType(contentType)
		if err != nil || mediaType != "application/json" {
			return nil, nil, errutil.UnsupportedMediaType("Unsupported Media Type: %s", contentType)
		}
	}
	w := route.ResponseWriter(ctx)
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(webhookBodyTimeout))
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, webhookBodyLimit))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return nil, nil, errutil.PayloadTooLarge("Request body is too large")
		}
		return nil, nil, errutil.BadRequest("Failed to read request body").WithErr(err)
	}
	return body, nil, nil
}

func (h *Handler) receiveWebhook(ctx context.Context, req *webhookReq, body []byte) ([]string, error) {
	if err := h.svc.VerifyWebhookSignature(ctx, req.Signature, body); err != nil {
		return nil, err
	}
	runIDs := []string{}
	event := models.ParseGitHubEvent(req.Event, body)
	if event == nil {
		return runIDs, nil
	}
	runs, err := h.svc.ReceiveWebhook(ctx, event)
	if err != nil {
		return nil, err
	}
	for _, run := range runs {
		runIDs = append(runIDs, run.ID())
	}
	return runIDs, nil
}
