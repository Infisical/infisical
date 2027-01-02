package auditlog

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type denialRecorder struct{ inputs []*PermissionDeniedInput }

func (d *denialRecorder) RecordPermissionDenied(_ context.Context, in *PermissionDeniedInput) {
	d.inputs = append(d.inputs, in)
}

func serveDenial(t *testing.T, identity *auth.Identity, err error) (*denialRecorder, *httptest.ResponseRecorder) {
	t.Helper()
	recorder := &denialRecorder{}
	written := 0
	write := WithPermissionDeniedAudit(recorder, func(w http.ResponseWriter, _ *http.Request, _ error) {
		written++
		w.WriteHeader(http.StatusForbidden)
	})
	mux := chi.NewRouter()
	mux.Get("/api/v1/projects/{projectId}/tags", func(w http.ResponseWriter, r *http.Request) {
		if identity != nil {
			r = r.WithContext(auth.WithIdentity(r.Context(), identity))
		}
		write(w, r, err)
	})
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/v1/projects/p1/tags", http.NoBody))
	require.Equal(t, 1, written)
	return recorder, res
}

func TestWithPermissionDeniedAudit_RecordsTheMissingPermissionOfAnAuthenticatedRequest(t *testing.T) {
	identity := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New(), IPAddress: "1.2.3.4", UserAgent: "cli", UserAgentType: "cli"}
	denied := Denied(errutil.Forbidden("no"), Denial{
		Action: "read", Subject: "secrets",
		SubjectFields: map[string]any{"environment": "dev", "tags": []string{"a"}, "body": map[string]any{"nested": true}},
	})

	recorder, res := serveDenial(t, identity, denied)
	require.Equal(t, http.StatusForbidden, res.Code)
	require.Len(t, recorder.inputs, 1)
	in := recorder.inputs[0]
	require.Equal(t, identity.OrgID.String(), in.OrgID)
	require.Equal(t, "p1", in.ProjectID)
	require.Equal(t, "1.2.3.4", in.IPAddress)
	require.Equal(t, "read", *in.Metadata.PermissionAction)
	require.Equal(t, "secrets", *in.Metadata.PermissionSubject)
	require.Equal(t, map[string]any{"environment": "dev", "tags": []string{"a"}}, in.Metadata.PermissionSubjectDetails)
	require.Equal(t, "ForbiddenError", in.Metadata.ErrorName)
	require.Equal(t, "/api/v1/projects/{projectId}/tags", *in.Metadata.Route)
	require.Equal(t, http.MethodGet, in.Metadata.Method)

	var clientErr *errutil.Error
	require.ErrorAs(t, denied, &clientErr)
	require.Equal(t, http.StatusForbidden, clientErr.Status)
}

func TestWithPermissionDeniedAudit_SkipsPlainRefusalsAndUnauthenticatedRequests(t *testing.T) {
	identity := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}

	recorder, _ := serveDenial(t, identity, errutil.Forbidden("plan restriction"))
	require.Empty(t, recorder.inputs)

	recorder, _ = serveDenial(t, nil, Denied(errutil.Forbidden("no"), Denial{Action: "read", Subject: "secrets"}))
	require.Empty(t, recorder.inputs)
}
