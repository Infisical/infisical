package auditlog

import (
	"context"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Denial names the permission an RBAC check refused.
type Denial struct {
	Action  string
	Subject string
	// SubjectFields are the fields the rule was checked against; only primitives and lists of
	// primitives are recorded, because the subject can wrap a request body.
	SubjectFields map[string]any
}

// DeniedError is a permission refusal that says which permission was missing. It unwraps to the
// *errutil.Error the client sees, so the response is the same as for any other refusal.
type DeniedError struct {
	Refusal *errutil.Error
	Denial  Denial
}

func (e *DeniedError) Error() string { return e.Refusal.Error() }
func (e *DeniedError) Unwrap() error { return e.Refusal }

// Denied marks err as an RBAC denial so the refused request is audited. Refusals without an action
// and subject (auth mode, plan, ownership checks) stay plain errors and are not recorded.
func Denied(err *errutil.Error, denial Denial) error {
	return &DeniedError{Refusal: err, Denial: denial}
}

func isPrimitive(value any) bool {
	switch value.(type) {
	case nil, string, bool, int, int32, int64, float32, float64:
		return true
	}
	return false
}

func subjectDetails(fields map[string]any) map[string]any {
	details := map[string]any{}
	for key, value := range fields {
		if list, ok := value.([]any); ok {
			allPrimitive := true
			for _, item := range list {
				allPrimitive = allPrimitive && isPrimitive(item)
			}
			if allPrimitive {
				details[key] = value
			}
			continue
		}
		if _, ok := value.([]string); ok || isPrimitive(value) {
			details[key] = value
		}
	}
	if len(details) == 0 {
		return nil
	}
	return details
}

// DenialRecorder records a refused request. *Service implements it.
type DenialRecorder interface {
	RecordPermissionDenied(ctx context.Context, in *PermissionDeniedInput)
}

// WithPermissionDeniedAudit wraps an error writer so every RBAC denial of an authenticated request
// is recorded before the error response is written.
func WithPermissionDeniedAudit(recorder DenialRecorder, write func(http.ResponseWriter, *http.Request, error)) func(http.ResponseWriter, *http.Request, error) {
	return func(w http.ResponseWriter, r *http.Request, err error) {
		if in := permissionDeniedInput(r, err); in != nil {
			// The request's context ends with the response; the record must outlive it.
			recorder.RecordPermissionDenied(context.WithoutCancel(r.Context()), in)
		}
		write(w, r, err)
	}
}

func permissionDeniedInput(r *http.Request, err error) *PermissionDeniedInput {
	var denied *DeniedError
	if !errors.As(err, &denied) {
		return nil
	}
	identity, identityErr := auth.IdentityFromContext(r.Context())
	if identityErr != nil || identity == nil {
		return nil
	}
	orgID := orgIDOf(identity)
	if orgID == "" {
		return nil
	}
	actor, actorErr := ActorFromIdentity(identity)
	if actorErr != nil {
		return nil
	}

	metadata := PermissionDeniedEventMetadata{
		PermissionSubjectDetails: subjectDetails(denied.Denial.SubjectFields),
		// Denials are logged under the name CASL denials always had.
		ErrorName: "ForbiddenError",
		Method:    r.Method,
	}
	if denied.Denial.Action != "" {
		metadata.PermissionAction = &denied.Denial.Action
	}
	if denied.Denial.Subject != "" {
		metadata.PermissionSubject = &denied.Denial.Subject
	}
	projectID := r.URL.Query().Get("projectId")
	if routeCtx := chi.RouteContext(r.Context()); routeCtx != nil {
		if pattern := routeCtx.RoutePattern(); pattern != "" {
			metadata.Route = &pattern
		}
		if fromPath := routeCtx.URLParam("projectId"); fromPath != "" {
			projectID = fromPath
		}
	}
	return &PermissionDeniedInput{
		OrgID: orgID, ProjectID: projectID, Metadata: metadata, Actor: actor,
		IPAddress: identity.IPAddress, UserAgent: identity.UserAgent, UserAgentType: identity.UserAgentType,
	}
}
