// Package handler serves the Microsoft autoenrollment CEP and CES SOAP endpoints at the server root.
package handler

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/msautoenrollment/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

const (
	soapContentType = "application/soap+xml"
	maxSoapBytes    = 64 << 10
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type soapReq struct {
	ApplicationID string `path:"applicationId"`
	ProfileID     string `path:"profileId"`
	Authorization string `header:"Authorization"`
}

type soapRes struct{ *service.Response }

func (r *soapRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	for k, v := range r.Headers {
		w.Header().Set(k, v)
	}
	w.Header().Set("Content-Type", soapContentType+"; charset=utf-8")
	w.WriteHeader(r.StatusCode)
	_, err := io.WriteString(w, r.Body)
	return err
}

func readEnvelope(ctx context.Context) (string, error) {
	r := route.Request(ctx)
	ct := r.Header.Get("Content-Type")
	if mt, _, err := mime.ParseMediaType(ct); err != nil || mt != soapContentType {
		return "", errutil.UnsupportedMediaType("Unsupported Media Type: %s", ct)
	}
	body, err := io.ReadAll(http.MaxBytesReader(route.ResponseWriter(ctx), r.Body, maxSoapBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return "", errutil.PayloadTooLarge("Request body is too large")
		}
		return "", errutil.BadRequest("Failed to read request body").WithErr(err)
	}
	return string(body), nil
}

func (h *Handler) serve(
	ctx context.Context, req *soapReq, call func(context.Context, service.Request) (*service.Response, error),
) (*soapRes, error) {
	applicationID, err := parseUUID(req.ApplicationID, "applicationId")
	if err != nil {
		return nil, err
	}
	profileID, err := parseUUID(req.ProfileID, "profileId")
	if err != nil {
		return nil, err
	}
	body, err := readEnvelope(ctx)
	if err != nil {
		return nil, err
	}
	res, err := call(ctx, service.Request{
		ApplicationID: applicationID,
		ProfileID:     profileID,
		Authorization: req.Authorization,
		Body:          body,
		ClientIP:      reqctx.ClientIP(ctx),
	})
	if err != nil {
		return nil, err
	}
	return &soapRes{res}, nil
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[soapReq, soapRes]{
		Method: http.MethodPost, Path: "/cep/applications/{applicationId}/profiles/{profileId}",
		OperationID: "getMicrosoftAutoenrollmentPolicies", RateLimit: ratelimit.MicrosoftAutoenrollmentLimit,
		MaxBodyBytes: maxSoapBytes,
		Handler: func(ctx context.Context, req *soapReq) (*soapRes, error) {
			return h.serve(ctx, req, h.svc.Policies)
		},
	})
	route.Register(r, route.Route[soapReq, soapRes]{
		Method: http.MethodPost, Path: "/ces/applications/{applicationId}/profiles/{profileId}",
		OperationID: "requestMicrosoftAutoenrollmentCertificate", RateLimit: ratelimit.MicrosoftAutoenrollmentLimit,
		MaxBodyBytes: maxSoapBytes,
		Handler: func(ctx context.Context, req *soapReq) (*soapRes, error) {
			return h.serve(ctx, req, h.svc.RequestSecurityToken)
		},
	})
}

// parseUUID mirrors Zod's .uuid(): the canonical 8-4-4-4-12 form in either case.
func parseUUID(value, field string) (uuid.UUID, error) {
	if !validate.IsUUID(value) {
		return uuid.Nil, &errutil.ValidationError{Issues: []errutil.Issue{errutil.InvalidString("uuid", field)}}
	}
	return uuid.MustParse(value), nil
}
