package reqctx

import (
	"context"
	"sync"
)

// Labels is what a request learned about its caller and target while it ran:
// the organization, user, identity and project the TS backend keeps in
// @fastify/request-context for the per-actor API metrics.
//
// A context value set by an inner middleware is invisible to the outer one that
// records the request once it finishes, so the outer one installs this holder
// and the inner ones fill it.
type Labels struct {
	mu   sync.Mutex
	data LabelValues
}

// LabelValues are the recorded values; an empty string means "not known".
type LabelValues struct {
	OrgID, OrgName           string
	UserID, UserEmail        string
	IdentityID, IdentityName string
	IdentityAuthMethod       string
	ProjectID, ProjectName   string
}

type labelsKey struct{}

// WithLabels installs an empty holder and returns it with the new context.
func WithLabels(ctx context.Context) (context.Context, *Labels) {
	labels := &Labels{}
	return context.WithValue(ctx, labelsKey{}, labels), labels
}

// Snapshot returns the values recorded so far.
func (l *Labels) Snapshot() LabelValues {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.data
}

func update(ctx context.Context, apply func(*LabelValues)) {
	labels, ok := ctx.Value(labelsKey{}).(*Labels)
	if !ok {
		return
	}
	labels.mu.Lock()
	defer labels.mu.Unlock()
	apply(&labels.data)
}

// The Record functions do nothing outside a request that collects labels.

func RecordOrg(ctx context.Context, id, name string) {
	update(ctx, func(v *LabelValues) { v.OrgID, v.OrgName = id, name })
}

func RecordUser(ctx context.Context, id, email string) {
	update(ctx, func(v *LabelValues) { v.UserID, v.UserEmail = id, email })
}

func RecordIdentity(ctx context.Context, id, name, authMethod string) {
	update(ctx, func(v *LabelValues) { v.IdentityID, v.IdentityName, v.IdentityAuthMethod = id, name, authMethod })
}

// RecordProject is the project a request resolved (recordProjectAccess in the TS backend).
func RecordProject(ctx context.Context, id, name string) {
	update(ctx, func(v *LabelValues) { v.ProjectID, v.ProjectName = id, name })
}
