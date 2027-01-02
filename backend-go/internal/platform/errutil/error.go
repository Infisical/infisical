package errutil

import "fmt"

// Error is the application-level error returned by services.
// It carries an HTTP-visible name, message, status code, and optional
// structured details. It implements the error interface.
type Error struct {
	// Name is the stable error class name sent in JSON responses (e.g. "NotFound").
	Name string
	// Status is the HTTP status code (e.g. 404).
	Status int
	// Message is the human-readable message sent to the client (4xx only; 5xx are masked).
	Message string
	// Details holds optional structured data (validation errors, policy info, etc.).
	// Omitted from JSON if nil.
	Details any
	// Err is the underlying error, if any. Never exposed to clients.
	Err error
	// ShowMessage sends Message to the client even on a 5xx.
	ShowMessage bool
}

// WithShownMessage keeps Message in the response of a 5xx, which is otherwise masked. Only for a
// message written for the user that names nothing internal.
func (e *Error) WithShownMessage() *Error {
	e.ShowMessage = true
	return e
}

func (e *Error) WithName(name string) *Error {
	e.Name = name
	return e
}

func (e *Error) WithStatus(status int) *Error {
	e.Status = status
	return e
}

func (e *Error) WithMessage(message string) *Error {
	e.Message = message
	return e
}

func (e *Error) Error() string {
	if e.Err != nil {
		return e.Message + ": " + e.Err.Error()
	}

	return e.Message
}

func (e *Error) Unwrap() error {
	return e.Err
}

// WithDetails attaches optional structured data to the error.
func (e *Error) WithDetails(details any) *Error {
	e.Details = details

	return e
}

// WithErr wraps an underlying cause. The cause is logged but never sent to clients.
func (e *Error) WithErr(err error) *Error {
	e.Err = err

	return e
}

// WithErrf wraps an underlying cause using fmt.Errorf formatting.
// Use this to add function context: .WithErrf("FunctionName(arg=%s): %w", argValue, err)
func (e *Error) WithErrf(format string, args ...any) *Error {
	e.Err = fmt.Errorf(format, args...)

	return e
}

// BadRequest creates a 400 error.
func BadRequest(format string, args ...any) *Error {
	return &Error{Name: "BadRequest", Status: 400, Message: fmt.Sprintf(format, args...)}
}

// Unauthorized creates a 401 error.
func Unauthorized(format string, args ...any) *Error {
	return &Error{Name: "UnauthorizedError", Status: 401, Message: fmt.Sprintf(format, args...)}
}

// Forbidden creates a 403 error.
func Forbidden(format string, args ...any) *Error {
	return &Error{Name: "ForbiddenError", Status: 403, Message: fmt.Sprintf(format, args...)}
}

// NotFound creates a 404 error.
func NotFound(format string, args ...any) *Error {
	return &Error{Name: "NotFound", Status: 404, Message: fmt.Sprintf(format, args...)}
}

// RateLimit creates a 429 error.
func RateLimit(format string, args ...any) *Error {
	return &Error{Name: "RateLimitExceeded", Status: 429, Message: fmt.Sprintf(format, args...)}
}

// InternalServer creates a 500 error.
func InternalServer(format string, args ...any) *Error {
	return &Error{Name: "InternalServerError", Status: 500, Message: fmt.Sprintf(format, args...)}
}

// DatabaseErr creates a 500 database error.
func DatabaseErr(format string, args ...any) *Error {
	return &Error{Name: "DatabaseError", Status: 500, Message: fmt.Sprintf(format, args...)}
}

// GatewayTimeout creates a 504 error.
func GatewayTimeout(format string, args ...any) *Error {
	return &Error{Name: "GatewayTimeoutError", Status: 504, Message: fmt.Sprintf(format, args...)}
}

// Conflict creates a 409 error.
func Conflict(format string, args ...any) *Error {
	return &Error{Name: "Conflict", Status: 409, Message: fmt.Sprintf(format, args...)}
}

// PayloadTooLarge creates a 413 error.
func PayloadTooLarge(format string, args ...any) *Error {
	return &Error{Name: "PayloadTooLarge", Status: 413, Message: fmt.Sprintf(format, args...)}
}

// UnsupportedMediaType creates a 415 error.
func UnsupportedMediaType(format string, args ...any) *Error {
	return &Error{Name: "UnsupportedMediaType", Status: 415, Message: fmt.Sprintf(format, args...)}
}

// UnprocessableEntity creates a 422 error.
func UnprocessableEntity(format string, args ...any) *Error {
	return &Error{Name: "UnprocessableEntity", Status: 422, Message: fmt.Sprintf(format, args...)}
}

// Issue is one request validation problem, shaped like a Zod issue because
// clients of the TypeScript backend read `message` as an array of these.
// The optional fields carry the extra keys Zod adds for each code; see zod.go for constructors.
type Issue struct {
	Code        string       `json:"code"`
	Message     string       `json:"message"`
	Path        []any        `json:"path"`
	Expected    string       `json:"expected,omitempty"`
	Received    any          `json:"received,omitempty"`
	Validation  string       `json:"validation,omitempty"`
	Options     []any        `json:"options,omitempty"`
	Minimum     any          `json:"minimum,omitempty"`
	Maximum     any          `json:"maximum,omitempty"`
	Type        string       `json:"type,omitempty"`
	Inclusive   *bool        `json:"inclusive,omitempty"`
	Exact       *bool        `json:"exact,omitempty"`
	UnionErrors []UnionError `json:"unionErrors,omitempty"`
}

// ValidationError is a request that failed schema validation. It renders as
// 422 {"error":"ValidationFailure","message":[...issues]}.
type ValidationError struct {
	Issues []Issue
}

func (e *ValidationError) Error() string {
	if len(e.Issues) == 0 {
		return "validation failed"
	}
	return fmt.Sprintf("validation failed: %v %s", e.Issues[0].Path, e.Issues[0].Message)
}

// Invalid builds a single-issue ValidationError for a hand-written Validate func.
func Invalid(message string, path ...any) *ValidationError {
	return &ValidationError{Issues: []Issue{Custom(message, path...)}}
}

// DailyQuotaExceeded creates the 429 for a quota counted over a day that is used up. An empty
// format gives the default message.
func DailyQuotaExceeded(format string, args ...any) *Error {
	message := "The daily quota has been used up. Try again after 00:00 UTC."
	if format != "" {
		message = fmt.Sprintf(format, args...)
	}
	return &Error{Name: "DailyQuotaExceeded", Status: 429, Message: message}
}

// ServerBusy creates the 503 for an instance shedding load. An empty format gives the default
// message.
func ServerBusy(format string, args ...any) *Error {
	message := "Infisical is handling too many requests right now. Please try again in a second"
	if format != "" {
		message = fmt.Sprintf(format, args...)
	}
	return &Error{Name: "ServerBusy", Status: 503, Message: message}
}

// PermissionBoundary creates the 403 for a refused change to another actor's roles or privileges.
func PermissionBoundary(format string, args ...any) *Error {
	return &Error{Name: "PermissionBoundaryError", Status: 403, Message: fmt.Sprintf(format, args...)}
}

// PermissionDenied creates the 403 for a refused permission check. matchedRules are the CASL rules
// that matched the check and are listed in the response details.
func PermissionDenied(action, subject string, matchedRules any) *Error {
	return &Error{
		Name:    "PermissionDenied",
		Status:  403,
		Message: fmt.Sprintf("You are not allowed to %s on %s", action, subject),
		Details: matchedRules,
	}
}

// NotImplemented creates a 501 error for behavior that is not available yet.
func NotImplemented(format string, args ...any) *Error {
	return &Error{Name: "NotImplemented", Status: 501, Message: fmt.Sprintf(format, args...)}
}
