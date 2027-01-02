package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/announcement/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type announcement struct {
	ID        string  `json:"id"`
	Title     string  `json:"title"`
	Body      string  `json:"body"`
	ImageURL  *string `json:"imageUrl"`
	Link      *string `json:"link"`
	LinkLabel *string `json:"linkLabel"`
	Published string  `json:"published"`
}

type recentResponse struct {
	Announcements []announcement `json:"announcements"`
	LastSeen      *string        `json:"lastSeenAnnouncementId"`
}

type seenRequest struct {
	Body seenBody
}

type seenBody struct {
	ID        string `json:"announcementId"`
	typeError string
}

func (b *seenBody) UnmarshalJSON(data []byte) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	id := fields["announcementId"]
	switch {
	case len(id) == 0:
		b.typeError = "Required"
	case string(id) == "null":
		b.typeError = "Expected string, received null"
	default:
		if err := json.Unmarshal(id, &b.ID); err != nil {
			var typeErr *json.UnmarshalTypeError
			if !errors.As(err, &typeErr) {
				return err
			}
			kind := typeErr.Value
			if strings.HasPrefix(kind, "number") {
				kind = "number"
			}
			b.typeError = "Expected string, received " + kind
		}
	}
	return nil
}

type seenResponse struct {
	LastSeen *string `json:"lastSeenAnnouncementId"`
}

type assetRequest struct {
	Filename string `path:"filename"`
}

type assetResponse struct {
	reader      io.ReadCloser
	contentType string
}

func (a *assetResponse) Respond(w http.ResponseWriter, r *http.Request) error {
	defer func() { _ = a.reader.Close() }()
	w.Header().Set("Content-Type", a.contentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return nil
	}
	_, err := io.Copy(w, a.reader)
	return err
}

func (h *Handler) Register(r *route.Router) {
	jwt := route.Auth(auth.AuthModeJWT)
	recent := route.Route[route.Empty, recentResponse]{
		Method: http.MethodGet, Path: "/recent", OperationID: "listRecentAnnouncements", Auth: jwt, RateLimit: route.ReadLimit, Handler: h.recent,
	}
	route.Register(r, recent)
	route.Register(r, route.Route[seenRequest, seenResponse]{
		Method: http.MethodPost, Path: "/seen", OperationID: "markAnnouncementSeen", Auth: jwt, RateLimit: route.WriteLimit,
		Validate: validateSeen, Handler: h.seen,
	})
	asset := route.Route[assetRequest, assetResponse]{
		Method: http.MethodGet, Path: "/assets/{filename}", RateLimit: route.ReadLimit, Handler: h.asset,
	}
	route.Register(r, asset)
	// Fastify also serves implicit HEAD requests for GET routes without documenting them.
	recent.Method, recent.OperationID, recent.Hidden = http.MethodHead, "", true
	route.Register(r, recent)
	asset.Method, asset.Hidden = http.MethodHead, true
	route.Register(r, asset)
}

func validateSeen(_ context.Context, req *seenRequest) error {
	var code, msg string
	switch {
	case req.Body.typeError != "":
		code, msg = "invalid_type", req.Body.typeError
	case req.Body.ID == "":
		code, msg = "too_small", "String must contain at least 1 character(s)"
	case len(utf16.Encode([]rune(req.Body.ID))) > 255:
		code, msg = "too_big", "String must contain at most 255 character(s)"
	default:
		return nil
	}
	return &errutil.ValidationError{Issues: []errutil.Issue{{Code: code, Message: msg, Path: []any{"announcementId"}}}}
}

func (h *Handler) recent(ctx context.Context, _ *route.Empty) (*recentResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if actor.AuthMode != auth.AuthModeJWT {
		return nil, errutil.Unauthorized("This endpoint can only be accessed by users")
	}
	rows, seen, err := h.svc.ListRecent(ctx, actor.ActorID)
	if err != nil {
		return nil, err
	}
	out := &recentResponse{LastSeen: seen, Announcements: make([]announcement, len(rows))}
	for i := range rows {
		a := &rows[i]
		out.Announcements[i] = announcement{ID: a.ID, Title: a.Title, Body: a.Body, ImageURL: a.ImageURL, Link: a.Link, LinkLabel: a.LinkLabel, Published: a.Published}
	}
	return out, nil
}

func (h *Handler) seen(ctx context.Context, req *seenRequest) (*seenResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if actor.AuthMode != auth.AuthModeJWT {
		return nil, errutil.Unauthorized("This endpoint can only be accessed by users")
	}
	seen, err := h.svc.MarkSeen(ctx, actor.ActorID, req.Body.ID)
	if err != nil {
		return nil, err
	}
	return &seenResponse{LastSeen: seen}, nil
}

func (h *Handler) asset(ctx context.Context, req *assetRequest) (*assetResponse, error) {
	name := req.Filename
	// Chi matches RawPath when present; Fastify passes a percent-decoded parameter.
	if route.Request(ctx).URL.RawPath != "" {
		var err error
		name, err = url.PathUnescape(name)
		if err != nil {
			return nil, errutil.NotFound("Asset not found")
		}
	}
	reader, err := h.svc.OpenAsset(ctx, name)
	if err != nil {
		return nil, err
	}
	mime := "application/octet-stream"
	switch strings.ToLower(path.Ext(name)) {
	case ".png":
		mime = "image/png"
	case ".jpg", ".jpeg":
		mime = "image/jpeg"
	case ".webp":
		mime = "image/webp"
	case ".gif":
		mime = "image/gif"
	}
	return &assetResponse{reader: reader, contentType: mime}, nil
}
