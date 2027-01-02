package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/handler"
	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	"github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	inappnotificationstest "github.com/infisical/api/internal/domain/platform/inappnotifications/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var (
	userID      = uuid.MustParse("11111111-1111-4111-8111-111111111111")
	otherUserID = uuid.MustParse("22222222-2222-4222-8222-222222222222")
	orgID       = uuid.MustParse("33333333-3333-4333-8333-333333333333")
)

type updatedEvent struct {
	orgID          uuid.UUID
	notificationID uuid.UUID
	isRead         bool
}

type fakeTelemetry struct{ updated []updatedEvent }

func (f *fakeTelemetry) NotificationUpdated(_ context.Context, actor *auth.Identity, notificationID uuid.UUID, isRead bool) {
	f.updated = append(f.updated, updatedEvent{orgID: actor.OrgID, notificationID: notificationID, isRead: isRead})
}

// routeGuards is what a route asked the router for: its rate-limit bucket and auth modes.
type routeGuards struct {
	limit route.RateLimit
	modes []auth.AuthMode
}

type harness struct {
	api       http.Handler
	store     *inappnotificationstest.FakeStore
	telemetry *fakeTelemetry
	spec      *route.Spec
	guards    map[string]*routeGuards
}

// build mounts the routes behind an auth hook that signs in the user named by the X-Test-User header.
func build(t *testing.T) *harness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := &harness{store: inappnotificationstest.NewFakeStore(), telemetry: &fakeTelemetry{}, spec: route.NewSpec(), guards: map[string]*routeGuards{}}
	svc := service.New(t.Context(), logger, &service.Deps{
		Store: h.store, Queue: nil,
		Tx: pgtx.NewInMemoryRunner(service.Stores{Notifications: h.store}, h.store.Snapshot), Pause: func(time.Duration) {},
	})

	guardsOf := func(r *http.Request) *routeGuards {
		key := r.Method + " " + chi.RouteContext(r.Context()).RoutePattern()
		if h.guards[key] == nil {
			h.guards[key] = &routeGuards{}
		}
		return h.guards[key]
	}
	errs := httpx.NewErrorWriter(logger)
	mux := chi.NewRouter()
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: errs.Write,
		RateLimit: func(limit route.RateLimit) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					guardsOf(r).limit = limit
					next.ServeHTTP(w, r)
				})
			}
		},
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					guardsOf(r).modes = spec.Modes
					signedIn, err := uuid.Parse(r.Header.Get("X-Test-User"))
					if err != nil {
						errs.Write(w, r, errutil.Unauthorized("Token missing"))
						return
					}
					identity := &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, ActorID: signedIn, OrgID: orgID}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), identity)))
				})
			}
		},
	}, h.spec)
	router.Route("/api/v1/notifications", handler.New(svc, h.telemetry).Register)
	h.api = mux
	return h
}

func (h *harness) seed(t *testing.T, owner uuid.UUID, isRead bool) *models.Notification {
	t.Helper()
	n, err := models.New(models.NewInput{
		UserID: owner.String(), OrgID: orgID.String(), Type: models.TypeImportFailed, Title: "Import failed", Body: "3 secrets could not be imported", Link: "/organizations/o/projects/p",
	}, time.Now().Add(-time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if isRead {
		n.MarkAsRead(time.Now())
	}
	if err := h.store.Insert(t.Context(), []*models.Notification{n}); err != nil {
		t.Fatal(err)
	}
	return n
}

func (h *harness) isRead(t *testing.T, id uuid.UUID) bool {
	t.Helper()
	n, err := h.store.FindByID(t.Context(), id)
	if err != nil || n == nil {
		t.Fatalf("notification %s not stored (err %v)", id, err)
	}
	return n.IsRead()
}

type response struct {
	status int
	raw    string
	body   map[string]any
}

func (h *harness) call(t *testing.T, as uuid.UUID, method, path, body string) response {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if as != uuid.Nil {
		req.Header.Set("X-Test-User", as.String())
	}
	rec := httptest.NewRecorder()
	h.api.ServeHTTP(rec, req)
	res := response{status: rec.Code, raw: rec.Body.String()}
	if res.raw != "" {
		if err := json.Unmarshal(rec.Body.Bytes(), &res.body); err != nil {
			t.Fatalf("%s %s: body is not JSON: %q", method, path, res.raw)
		}
	}
	return res
}

func (r response) assertError(t *testing.T, status int, name string) {
	t.Helper()
	if r.status != status || r.body["error"] != name {
		t.Fatalf("got %d %s, want %d %s", r.status, r.raw, status, name)
	}
}

func TestRoutes_UseTheSameGuardsAndOperationIDsAsTheFastifyRouter(t *testing.T) {
	h := build(t)
	n := h.seed(t, userID, false)
	one := "/api/v1/notifications/user/" + n.ID().String()

	routes := []struct {
		method, path, pattern, operationID, body string
		limit                                    route.RateLimit
	}{
		{http.MethodGet, "/api/v1/notifications/user", "/api/v1/notifications/user", "listUserNotifications", "", route.ReadLimit},
		{http.MethodPatch, one, "/api/v1/notifications/user/{notificationId}", "updateUserNotification", `{"isRead":true}`, route.WriteLimit},
		{http.MethodPost, "/api/v1/notifications/user/mark-as-read", "/api/v1/notifications/user/mark-as-read", "markUserNotificationsAsRead", "", route.WriteLimit},
		{http.MethodDelete, one, "/api/v1/notifications/user/{notificationId}", "deleteUserNotification", "", route.WriteLimit},
		{http.MethodDelete, "/api/v1/notifications/user", "/api/v1/notifications/user", "deleteUserNotifications", "", route.WriteLimit},
	}
	paths, ok := h.spec.Document()["paths"].(map[string]any)
	if !ok {
		t.Fatal("OpenAPI document has no paths")
	}
	for _, rt := range routes {
		t.Run(rt.operationID, func(t *testing.T) {
			h.call(t, uuid.Nil, rt.method, rt.path, rt.body).assertError(t, http.StatusUnauthorized, "UnauthorizedError")
			if res := h.call(t, userID, rt.method, rt.path, rt.body); res.status >= 300 {
				t.Fatalf("got %d %s", res.status, res.raw)
			}
			guards := h.guards[rt.method+" "+rt.pattern]
			if guards == nil || guards.limit != rt.limit || !slices.Equal(guards.modes, []auth.AuthMode{auth.AuthModeJWT}) {
				t.Fatalf("guards %+v, want %s limit and JWT only", guards, rt.limit)
			}
			encoded, err := json.Marshal(paths[rt.pattern])
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(encoded), `"operationId":"`+rt.operationID+`"`) {
				t.Fatalf("operationId %s not documented on %s: %s", rt.operationID, rt.pattern, encoded)
			}
		})
	}
}

func TestListUserNotifications_ReturnsTheRowShapeOfUserNotificationsSchema(t *testing.T) {
	h := build(t)
	n := h.seed(t, userID, false)
	h.seed(t, otherUserID, false)

	res := h.call(t, userID, http.MethodGet, "/api/v1/notifications/user", "")
	if res.status != http.StatusOK {
		t.Fatalf("got %d %s", res.status, res.raw)
	}
	listed, ok := res.body["notifications"].([]any)
	if !ok || len(listed) != 1 {
		t.Fatalf("want only the caller's notification, got %s", res.raw)
	}
	got, ok := listed[0].(map[string]any)
	if !ok {
		t.Fatalf("got %s", res.raw)
	}
	want := map[string]any{
		"id": n.ID().String(), "userId": userID.String(), "orgId": orgID.String(), "type": "import-failed", "title": "Import failed",
		"body": "3 secrets could not be imported", "link": "/organizations/o/projects/p", "isRead": false,
	}
	for key, value := range want {
		if got[key] != value {
			t.Errorf("%s = %v, want %v", key, got[key], value)
		}
	}
	for _, key := range []string{"createdAt", "updatedAt"} {
		stamp, isString := got[key].(string)
		if _, err := time.Parse(time.RFC3339Nano, stamp); !isString || err != nil {
			t.Errorf("%s = %v, want an ISO timestamp", key, got[key])
		}
	}
	if len(got) != len(want)+2 {
		t.Errorf("unexpected keys in %v", got)
	}
}

func TestListUserNotifications_AnswersAnEmptyInboxWithAnEmptyArray(t *testing.T) {
	res := build(t).call(t, userID, http.MethodGet, "/api/v1/notifications/user", "")
	if res.status != http.StatusOK || strings.TrimSpace(res.raw) != `{"notifications":[]}` {
		t.Fatalf("got %d %s", res.status, res.raw)
	}
}

func TestUpdateUserNotification_ChangesTheReadStateAndRecordsTheTelemetryEvent(t *testing.T) {
	h := build(t)
	n := h.seed(t, userID, false)

	res := h.call(t, userID, http.MethodPatch, "/api/v1/notifications/user/"+n.ID().String(), `{"isRead":true}`)
	if res.status != http.StatusOK {
		t.Fatalf("got %d %s", res.status, res.raw)
	}
	updated, ok := res.body["notification"].(map[string]any)
	if !ok || updated["id"] != n.ID().String() || updated["isRead"] != true {
		t.Fatalf("got %s", res.raw)
	}
	if !h.isRead(t, n.ID()) {
		t.Fatal("notification was not marked read")
	}
	if want := []updatedEvent{{orgID: orgID, notificationID: n.ID(), isRead: true}}; !slices.Equal(h.telemetry.updated, want) {
		t.Fatalf("telemetry %+v, want %+v", h.telemetry.updated, want)
	}
}

func TestUpdateUserNotification_RejectsBadInputAndLeavesTheNotificationUnread(t *testing.T) {
	h := build(t)
	n := h.seed(t, userID, false)
	one := "/api/v1/notifications/user/" + n.ID().String()

	cases := []struct {
		name, path, body string
		as               uuid.UUID
		status           int
		errName          string
	}{
		{"isRead missing", one, `{}`, userID, http.StatusUnprocessableEntity, "ValidationFailure"},
		{"isRead not a boolean", one, `{"isRead":"yes"}`, userID, http.StatusUnprocessableEntity, "ValidationFailure"},
		{"id not a uuid", "/api/v1/notifications/user/not-a-uuid", `{"isRead":true}`, userID, http.StatusUnprocessableEntity, "ValidationFailure"},
		{"unknown id", "/api/v1/notifications/user/" + uuid.NewString(), `{"isRead":true}`, userID, http.StatusNotFound, "NotFound"},
		{"another user's notification", one, `{"isRead":true}`, otherUserID, http.StatusNotFound, "NotFound"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h.call(t, tc.as, http.MethodPatch, tc.path, tc.body).assertError(t, tc.status, tc.errName)
			if h.isRead(t, n.ID()) {
				t.Fatal("notification was marked read")
			}
			if len(h.telemetry.updated) != 0 {
				t.Fatalf("telemetry recorded for a rejected update: %+v", h.telemetry.updated)
			}
		})
	}
}

func TestDeleteUserNotification_ReturnsTheDeletedNotification(t *testing.T) {
	h := build(t)
	n := h.seed(t, userID, false)

	res := h.call(t, userID, http.MethodDelete, "/api/v1/notifications/user/"+n.ID().String(), "")
	deleted, ok := res.body["notification"].(map[string]any)
	if res.status != http.StatusOK || !ok || deleted["id"] != n.ID().String() {
		t.Fatalf("got %d %s", res.status, res.raw)
	}
	if len(h.store.All()) != 0 {
		t.Fatal("notification is still stored")
	}
}

func TestDeleteUserNotification_RejectsAnotherUsersNotificationAndKeepsIt(t *testing.T) {
	h := build(t)
	n := h.seed(t, userID, false)

	res := h.call(t, otherUserID, http.MethodDelete, "/api/v1/notifications/user/"+n.ID().String(), "")
	res.assertError(t, http.StatusNotFound, "NotFound")
	if res.body["message"] != "Notification not found" {
		t.Fatalf("got %s", res.raw)
	}
	h.call(t, userID, http.MethodDelete, "/api/v1/notifications/user/not-a-uuid", "").assertError(t, http.StatusUnprocessableEntity, "ValidationFailure")
	if len(h.store.All()) != 1 {
		t.Fatal("notification was deleted")
	}
}

func TestMarkUserNotificationsAsRead_AnswersWithAnEmpty200AndTouchesOnlyTheCallersInbox(t *testing.T) {
	h := build(t)
	mine, theirs := h.seed(t, userID, false), h.seed(t, otherUserID, false)

	res := h.call(t, userID, http.MethodPost, "/api/v1/notifications/user/mark-as-read", "")
	if res.status != http.StatusOK || res.raw != "" {
		t.Fatalf("got %d %q", res.status, res.raw)
	}
	if !h.isRead(t, mine.ID()) || h.isRead(t, theirs.ID()) {
		t.Fatal("want the caller's notification read and the other user's unread")
	}
}

func TestDeleteUserNotifications_AnswersWithAnEmpty204AndKeepsUnreadAndOtherUsers(t *testing.T) {
	h := build(t)
	read, unread, theirs := h.seed(t, userID, true), h.seed(t, userID, false), h.seed(t, otherUserID, true)

	res := h.call(t, userID, http.MethodDelete, "/api/v1/notifications/user", "")
	if res.status != http.StatusNoContent || res.raw != "" {
		t.Fatalf("got %d %q", res.status, res.raw)
	}
	kept := []uuid.UUID{}
	for _, n := range h.store.All() {
		kept = append(kept, n.ID())
	}
	if len(kept) != 2 || slices.Contains(kept, read.ID()) || !slices.Contains(kept, unread.ID()) || !slices.Contains(kept, theirs.ID()) {
		t.Fatalf("kept %v", kept)
	}
}
