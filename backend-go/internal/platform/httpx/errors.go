// Package httpx holds the HTTP plumbing shared by every domain handler.
package httpx

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/requestid"
)

// ErrorBody is the wire format of every error response
// (backend/src/server/plugins/error-handler.ts).
type ErrorBody struct {
	ReqID      string `json:"reqId"`
	StatusCode int    `json:"statusCode"`
	Message    any    `json:"message"`
	Error      string `json:"error"`
	Details    any    `json:"details,omitempty"`
}

// ErrorWriter renders errors and logs them (warn for 4xx, error for 5xx).
type ErrorWriter struct {
	Logger *slog.Logger
}

func NewErrorWriter(logger *slog.Logger) *ErrorWriter { return &ErrorWriter{Logger: logger} }

// Write is the route.Hooks.WriteError implementation.
func (e *ErrorWriter) Write(w http.ResponseWriter, r *http.Request, err error) {
	ctx := r.Context()
	body := ErrorBody{ReqID: requestid.FromContext(ctx)}

	var domainErr *errutil.Error
	var validationErr *errutil.ValidationError
	switch {
	case errors.As(err, &validationErr):
		body.StatusCode, body.Error, body.Message = http.StatusUnprocessableEntity, "ValidationFailure", validationErr.Issues
	case errors.As(err, &domainErr):
		body.StatusCode, body.Error, body.Message, body.Details = domainErr.Status, domainErr.Name, domainErr.Message, domainErr.Details
		if body.StatusCode == 0 {
			body.StatusCode = http.StatusInternalServerError
		}
	case errors.Is(err, context.Canceled):
		body.StatusCode, body.Error, body.Message = 499, "ClientClosedRequestError", "Client closed request"
	default:
		body.StatusCode, body.Error = http.StatusInternalServerError, "InternalServerError"
	}

	attrs := []any{slog.String("reqId", body.ReqID), slog.Int("status", body.StatusCode), slog.String("name", body.Error), slog.Any("cause", err)}
	if body.StatusCode >= http.StatusInternalServerError {
		e.Logger.ErrorContext(ctx, "server error", attrs...)
		if domainErr == nil || !domainErr.ShowMessage {
			body.Message = "Something went wrong"
		}
		body.Details = nil
	} else {
		e.Logger.WarnContext(ctx, "client error", attrs...)
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(body.StatusCode)
	_ = json.NewEncoder(w).Encode(body)
}
