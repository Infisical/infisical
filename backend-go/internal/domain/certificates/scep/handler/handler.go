// Package handler serves SCEP under /scep: GET and POST on pkiclient.exe carry binary CMS messages, and the
// challenge routes return the challenge as plain text.
package handler

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

const maxMessageBytes = 64 << 10

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type getReq struct {
	ProfileID string  `path:"profileId"`
	Operation string  `query:"operation" validate:"required"`
	Message   *string `query:"message"`
}

type getApplicationReq struct {
	ApplicationID string  `path:"applicationId"`
	ProfileID     string  `path:"profileId"`
	Operation     string  `query:"operation" validate:"required"`
	Message       *string `query:"message"`
}

type postReq struct {
	ProfileID string  `path:"profileId"`
	Operation *string `query:"operation"`
}

type postApplicationReq struct {
	ApplicationID string  `path:"applicationId"`
	ProfileID     string  `path:"profileId"`
	Operation     *string `query:"operation"`
}

type challengeReq struct {
	ProfileID string `path:"profileId"`
}

type challengeApplicationReq struct {
	ApplicationID string `path:"applicationId"`
	ProfileID     string `path:"profileId"`
}

// rawRes writes a non-JSON SCEP body with its content type.
type rawRes struct {
	contentType string
	body        []byte
}

func (r *rawRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", r.contentType)
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(r.body)
	return err
}

func scope(profileID, applicationID string) (service.Scope, error) {
	var s service.Scope
	if applicationID != "" {
		id, err := parseUUID(applicationID, "applicationId")
		if err != nil {
			return s, err
		}
		s.ApplicationID = &id
	}
	id, err := parseUUID(profileID, "profileId")
	s.ProfileID = id
	return s, err
}

// parseUUID mirrors Zod's .uuid(): the canonical 8-4-4-4-12 form in either case.
func parseUUID(value, field string) (uuid.UUID, error) {
	if !validate.IsUUID(value) {
		return uuid.Nil, &errutil.ValidationError{Issues: []errutil.Issue{errutil.InvalidString("uuid", field)}}
	}
	return uuid.MustParse(value), nil
}

func (h *Handler) get(ctx context.Context, sc service.Scope, req *getReq) (*rawRes, error) {
	switch req.Operation {
	case "GetCACaps":
		caps, err := h.svc.CACaps(ctx, sc)
		if err != nil {
			return nil, err
		}
		return &rawRes{contentType: "text/plain", body: []byte(caps)}, nil
	case "GetCACert":
		bundle, err := h.svc.CACert(ctx, sc)
		if err != nil {
			return nil, err
		}
		return &rawRes{contentType: "application/x-x509-ca-ra-cert", body: bundle}, nil
	case "PKIOperation":
		if req.Message == nil || *req.Message == "" {
			return nil, errutil.BadRequest("Missing message parameter for PKIOperation")
		}
		message, _ := base64.StdEncoding.DecodeString(*req.Message)
		return h.pkiOperation(ctx, sc, message)
	default:
		return nil, errutil.BadRequest("Unsupported SCEP operation: %s", req.Operation)
	}
}

func (h *Handler) pkiOperation(ctx context.Context, sc service.Scope, message []byte) (*rawRes, error) {
	clientIP := reqctx.ClientIP(ctx)
	if clientIP == "" {
		clientIP = "unknown"
	}
	out, err := h.svc.PKIOperation(ctx, sc, message, clientIP)
	if err != nil {
		return nil, err
	}
	return &rawRes{contentType: "application/x-pki-message", body: out}, nil
}

// readMessage accepts the content types the TS parsers register; a POST without one is treated as
// application/x-pki-message, since SCEP clients often omit it.
func readMessage(ctx context.Context) ([]byte, error) {
	r := route.Request(ctx)
	if ct := r.Header.Get("Content-Type"); ct != "" {
		mt, _, err := mime.ParseMediaType(ct)
		if err != nil || (mt != "application/x-pki-message" && mt != "application/octet-stream") {
			return nil, errutil.UnsupportedMediaType("Unsupported Media Type: %s", ct)
		}
	}
	body, err := io.ReadAll(http.MaxBytesReader(route.ResponseWriter(ctx), r.Body, maxMessageBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return nil, errutil.PayloadTooLarge("Request body is too large")
		}
		return nil, errutil.BadRequest("Failed to read request body").WithErr(err)
	}
	if len(body) == 0 {
		return nil, errutil.BadRequest("Empty PKIOperation request body")
	}
	return body, nil
}

func (h *Handler) post(ctx context.Context, sc service.Scope) (*rawRes, error) {
	message, err := readMessage(ctx)
	if err != nil {
		return nil, err
	}
	return h.pkiOperation(ctx, sc, message)
}

func (h *Handler) challenge(ctx context.Context, sc service.Scope) (*rawRes, error) {
	challenge, err := h.svc.GenerateDynamicChallenge(ctx, sc)
	if err != nil {
		return nil, err
	}
	return &rawRes{contentType: "text/plain", body: []byte(strings.TrimSpace(challenge))}, nil
}

var challengeAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[getReq, rawRes]{
		Method: http.MethodGet, Path: "/{profileId}/pkiclient.exe", OperationID: "getScepOperation",
		Hidden: true, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *getReq) (*rawRes, error) {
			sc, err := scope(req.ProfileID, "")
			if err != nil {
				return nil, err
			}
			return h.get(ctx, sc, req)
		},
	})
	route.Register(r, route.Route[postReq, rawRes]{
		Method: http.MethodPost, Path: "/{profileId}/pkiclient.exe", OperationID: "postScepOperation",
		Hidden: true, RateLimit: route.WriteLimit, MaxBodyBytes: maxMessageBytes,
		Handler: func(ctx context.Context, req *postReq) (*rawRes, error) {
			sc, err := scope(req.ProfileID, "")
			if err != nil {
				return nil, err
			}
			return h.post(ctx, sc)
		},
	})
	route.Register(r, route.Route[challengeReq, rawRes]{
		Method: http.MethodPost, Path: "/{profileId}/challenge", OperationID: "generateScepDynamicChallenge",
		Hidden: true, RateLimit: route.WriteLimit, Auth: challengeAuth,
		Handler: func(ctx context.Context, req *challengeReq) (*rawRes, error) {
			sc, err := scope(req.ProfileID, "")
			if err != nil {
				return nil, err
			}
			return h.challenge(ctx, sc)
		},
	})
	route.Register(r, route.Route[challengeApplicationReq, rawRes]{
		Method: http.MethodPost, Path: "/applications/{applicationId}/profiles/{profileId}/challenge",
		OperationID: "generateScepApplicationDynamicChallenge", Hidden: true, RateLimit: route.WriteLimit, Auth: challengeAuth,
		Handler: func(ctx context.Context, req *challengeApplicationReq) (*rawRes, error) {
			sc, err := scope(req.ProfileID, req.ApplicationID)
			if err != nil {
				return nil, err
			}
			return h.challenge(ctx, sc)
		},
	})
	route.Register(r, route.Route[getApplicationReq, rawRes]{
		Method: http.MethodGet, Path: "/applications/{applicationId}/profiles/{profileId}/pkiclient.exe",
		OperationID: "getScepApplicationOperation", Hidden: true, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *getApplicationReq) (*rawRes, error) {
			sc, err := scope(req.ProfileID, req.ApplicationID)
			if err != nil {
				return nil, err
			}
			return h.get(ctx, sc, &getReq{ProfileID: req.ProfileID, Operation: req.Operation, Message: req.Message})
		},
	})
	route.Register(r, route.Route[postApplicationReq, rawRes]{
		Method: http.MethodPost, Path: "/applications/{applicationId}/profiles/{profileId}/pkiclient.exe",
		OperationID: "postScepApplicationOperation", Hidden: true, RateLimit: route.WriteLimit, MaxBodyBytes: maxMessageBytes,
		Handler: func(ctx context.Context, req *postApplicationReq) (*rawRes, error) {
			sc, err := scope(req.ProfileID, req.ApplicationID)
			if err != nil {
				return nil, err
			}
			return h.post(ctx, sc)
		},
	})
}
