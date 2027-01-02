package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
	"github.com/infisical/api/internal/domain/certificates/acme/service"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// directoryResponse is the unsigned directory document, or the problem for a malformed profile ID.
type directoryResponse struct {
	body    *directoryRes
	problem *models.Problem
}

func (res *directoryResponse) Respond(w http.ResponseWriter, r *http.Request) error {
	if res.problem != nil {
		writeProblem(w, r, res.problem)
		return nil
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	return json.NewEncoder(w).Encode(res.body)
}

type nonceResponse struct {
	status  int
	nonce   string
	problem *models.Problem
}

func (res *nonceResponse) Respond(w http.ResponseWriter, r *http.Request) error {
	if res.problem != nil {
		writeProblem(w, r, res.problem)
		return nil
	}
	w.Header().Set("Replay-Nonce", res.nonce)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(res.status)
	return nil
}

func isoTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func toOrderBody(v *service.OrderView) orderBody {
	out := orderBody{
		Status: string(v.Status), Expires: isoTime(v.Expires), Finalize: v.Finalize,
		Identifiers: make([]identifierBody, 0, len(v.Identifiers)), Authorizations: v.Authorizations,
	}
	if v.NotBefore != nil {
		out.NotBefore = isoTime(*v.NotBefore)
	}
	if v.NotAfter != nil {
		out.NotAfter = isoTime(*v.NotAfter)
	}
	for _, id := range v.Identifiers {
		out.Identifiers = append(out.Identifiers, identifierBody{Type: string(id.Type), Value: id.Value})
	}
	if v.Certificate != nil {
		out.Certificate = *v.Certificate
	}
	return out
}

func toAccountBody(v *service.AccountView) accountBody {
	return accountBody{Status: "valid", Contact: v.Contact, Orders: v.Orders}
}

func (h *Handler) directory(ctx context.Context, profileID, applicationID string, scoped bool) (*directoryResponse, error) {
	params := [][2]string{{"profileId", profileID}}
	if scoped {
		params = [][2]string{{"applicationId", applicationID}, {"profileId", profileID}}
	}
	ids, problem := parseIDs(params...)
	if problem != nil {
		return &directoryResponse{problem: problem}, nil
	}
	var appID *uuid.UUID
	if scoped {
		appID = &ids[0]
	}
	dir, err := h.svc.Directory(ctx, ids[len(ids)-1], appID)
	if err != nil {
		problem, err := asProblem(err)
		if err != nil {
			return nil, err
		}
		return &directoryResponse{problem: problem}, nil
	}
	return &directoryResponse{body: &directoryRes{
		NewNonce: dir.NewNonce, NewAccount: dir.NewAccount, NewOrder: dir.NewOrder,
		Meta: directoryMeta{ExternalAccountRequired: dir.ExternalAccountRequired},
	}}, nil
}

func (h *Handler) nonce(ctx context.Context, profileID string, status int) (*nonceResponse, error) {
	ids, problem := parseIDs([2]string{"profileId", profileID})
	if problem != nil {
		return &nonceResponse{problem: problem}, nil
	}
	nonce, err := h.svc.NewNonce(ctx, ids[0])
	if err != nil {
		problem, err := asProblem(err)
		if err != nil {
			return nil, err
		}
		return &nonceResponse{problem: problem}, nil
	}
	return &nonceResponse{status: status, nonce: nonce}, nil
}

func (h *Handler) newAccount(ctx context.Context, profileID, applicationID string, scoped bool) (*acmeRes, error) {
	params := [][2]string{{"profileId", profileID}}
	if scoped {
		params = [][2]string{{"applicationId", applicationID}, {"profileId", profileID}}
	}
	ids, problem := parseIDs(params...)
	if problem != nil {
		return &acmeRes{problem: problem}, nil
	}
	var appID *uuid.UUID
	if scoped {
		appID = &ids[0]
	}
	profile := ids[len(ids)-1]
	c, problem := call(ctx, profile, appID)
	if problem != nil {
		return &acmeRes{problem: problem}, nil
	}
	view, reply, err := h.svc.CreateAccount(ctx, c)
	var body any
	if view != nil {
		body = toAccountBody(view)
	}
	return h.finish(ctx, profile, reply, body, "", err)
}

// signed parses the path IDs and the JWS, then runs fn; any problem short-circuits into the response.
func (h *Handler) signed(ctx context.Context, params [][2]string, fn func(c service.Call, ids []uuid.UUID) (service.Reply, any, string, error)) (*acmeRes, error) {
	ids, problem := parseIDs(params...)
	if problem != nil {
		return &acmeRes{problem: problem}, nil
	}
	c, problem := call(ctx, ids[0], nil)
	if problem != nil {
		return &acmeRes{problem: problem}, nil
	}
	reply, body, pem, err := fn(c, ids)
	return h.finish(ctx, ids[0], reply, body, pem, err)
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[profileReq, directoryResponse]{
		Method: http.MethodGet, Path: "/profiles/{profileId}/directory",
		OperationID: "getAcmeDirectory", Tags: tags, RateLimit: route.ReadLimit,
		Description: "ACME Directory - provides URLs for the client to make API calls to",
		Handler: func(ctx context.Context, req *profileReq) (*directoryResponse, error) {
			return h.directory(ctx, req.ProfileID, "", false)
		},
	})
	route.Register(r, route.Route[profileReq, nonceResponse]{
		Method: http.MethodHead, Path: "/profiles/{profileId}/new-nonce",
		Tags: tags, RateLimit: route.ReadLimit,
		Description: "ACME New Nonce - generate a new nonce and return in Replay-Nonce header",
		Handler: func(ctx context.Context, req *profileReq) (*nonceResponse, error) {
			return h.nonce(ctx, req.ProfileID, http.StatusOK)
		},
	})
	route.Register(r, route.Route[profileReq, nonceResponse]{
		Method: http.MethodGet, Path: "/profiles/{profileId}/new-nonce",
		OperationID: "getAcmeNewNonce", Tags: tags, RateLimit: route.ReadLimit, Status: http.StatusNoContent,
		Description: "ACME New Nonce (GET) - generate a new nonce and return in Replay-Nonce header with 204 No Content",
		Handler: func(ctx context.Context, req *profileReq) (*nonceResponse, error) {
			return h.nonce(ctx, req.ProfileID, http.StatusNoContent)
		},
	})
	route.Register(r, route.Route[profileReq, acmeRes]{
		Method: http.MethodPost, Path: "/profiles/{profileId}/new-account",
		OperationID: "createAcmeAccount", Tags: tags, RateLimit: route.WriteLimit,
		Description: "ACME New Account - register a new account or find existing one",
		Handler: func(ctx context.Context, req *profileReq) (*acmeRes, error) {
			return h.newAccount(ctx, req.ProfileID, "", false)
		},
	})
	route.Register(r, route.Route[accountReq, acmeRes]{
		Method: http.MethodPost, Path: "/profiles/{profileId}/accounts/{accountId}",
		OperationID: "deactivateAcmeAccount", Tags: tags, RateLimit: route.WriteLimit,
		Description: "ACME Account Deactivation",
		Handler: func(ctx context.Context, req *accountReq) (*acmeRes, error) {
			return h.signed(ctx, [][2]string{{"profileId", req.ProfileID}, {"accountId", req.AccountID}}, func(c service.Call, ids []uuid.UUID) (service.Reply, any, string, error) {
				reply, err := h.svc.DeactivateAccount(ctx, c, ids[1])
				return reply, map[string]string{"status": "deactivated"}, "", err
			})
		},
	})
	route.Register(r, route.Route[profileReq, acmeRes]{
		Method: http.MethodPost, Path: "/profiles/{profileId}/new-order",
		OperationID: "createAcmeOrder", Tags: tags, RateLimit: route.WriteLimit,
		Description: "ACME New Order - apply for a new certificate",
		Handler: func(ctx context.Context, req *profileReq) (*acmeRes, error) {
			return h.signed(ctx, [][2]string{{"profileId", req.ProfileID}}, func(c service.Call, _ []uuid.UUID) (service.Reply, any, string, error) {
				return orderOutcome(h.svc.CreateOrder(ctx, c))
			})
		},
	})
	route.Register(r, route.Route[orderReq, acmeRes]{
		Method: http.MethodPost, Path: "/profiles/{profileId}/orders/{orderId}",
		OperationID: "getAcmeOrder", Tags: tags, RateLimit: route.ReadLimit,
		Description: "ACME Get Order - return status and details of the order",
		Handler: func(ctx context.Context, req *orderReq) (*acmeRes, error) {
			return h.signed(ctx, [][2]string{{"profileId", req.ProfileID}, {"orderId", req.OrderID}}, func(c service.Call, ids []uuid.UUID) (service.Reply, any, string, error) {
				return orderOutcome(h.svc.GetOrder(ctx, c, ids[1]))
			})
		},
	})
	route.Register(r, route.Route[orderReq, acmeRes]{
		Method: http.MethodPost, Path: "/profiles/{profileId}/orders/{orderId}/finalize",
		OperationID: "finalizeAcmeOrder", Tags: tags, RateLimit: route.WriteLimit,
		Description: "ACME Finalize Order - finalize cert order by providing CSR",
		Handler: func(ctx context.Context, req *orderReq) (*acmeRes, error) {
			return h.signed(ctx, [][2]string{{"profileId", req.ProfileID}, {"orderId", req.OrderID}}, func(c service.Call, ids []uuid.UUID) (service.Reply, any, string, error) {
				return orderOutcome(h.svc.FinalizeOrder(ctx, c, ids[1]))
			})
		},
	})
	route.Register(r, route.Route[accountReq, acmeRes]{
		Method: http.MethodPost, Path: "/profiles/{profileId}/accounts/{accountId}/orders",
		OperationID: "listAcmeOrders", Tags: tags, RateLimit: route.ReadLimit,
		Description: "ACME List Orders - get existing orders from current account",
		Handler: func(ctx context.Context, req *accountReq) (*acmeRes, error) {
			return h.signed(ctx, [][2]string{{"profileId", req.ProfileID}, {"accountId", req.AccountID}}, func(c service.Call, ids []uuid.UUID) (service.Reply, any, string, error) {
				orders, reply, err := h.svc.ListOrders(ctx, c, ids[1])
				return reply, ordersBody{Orders: orders}, "", err
			})
		},
	})
	route.Register(r, route.Route[orderReq, acmeRes]{
		Method: http.MethodPost, Path: "/profiles/{profileId}/orders/{orderId}/certificate",
		OperationID: "downloadAcmeCertificate", Tags: tags, RateLimit: route.ReadLimit,
		Description: "ACME Download Certificate - download certificate when ready",
		Handler: func(ctx context.Context, req *orderReq) (*acmeRes, error) {
			return h.signed(ctx, [][2]string{{"profileId", req.ProfileID}, {"orderId", req.OrderID}}, func(c service.Call, ids []uuid.UUID) (service.Reply, any, string, error) {
				pem, reply, err := h.svc.DownloadCertificate(ctx, c, ids[1])
				return reply, nil, pem, err
			})
		},
	})
	route.Register(r, route.Route[authorizationReq, acmeRes]{
		Method: http.MethodPost, Path: "/profiles/{profileId}/authorizations/{authzId}",
		OperationID: "getAcmeAuthorization", Tags: tags, RateLimit: route.ReadLimit,
		Description: "ACME Identifier Authorization - get authorization info (challenges)",
		Handler: func(ctx context.Context, req *authorizationReq) (*acmeRes, error) {
			return h.signed(ctx, [][2]string{{"profileId", req.ProfileID}, {"authzId", req.AuthzID}}, func(c service.Call, ids []uuid.UUID) (service.Reply, any, string, error) {
				view, reply, err := h.svc.GetAuthorization(ctx, c, ids[1])
				if err != nil {
					return reply, nil, "", err
				}
				body := authorizationBody{
					Status: string(view.Status), Expires: isoTime(view.Expires), Wildcard: view.Wildcard,
					Identifier: identifierBody{Type: string(view.Identifier.Type), Value: view.Identifier.Value},
					Challenges: make([]challengeBody, 0, len(view.Challenges)),
				}
				for _, ch := range view.Challenges {
					body.Challenges = append(body.Challenges, toChallengeBody(ch))
				}
				return reply, body, "", nil
			})
		},
	})
	route.Register(r, route.Route[challengeReq, acmeRes]{
		Method: http.MethodPost, Path: "/profiles/{profileId}/authorizations/{authzId}/challenges/{challengeId}",
		OperationID: "respondToAcmeChallenge", Tags: tags, RateLimit: route.WriteLimit,
		Description: "ACME Respond to Challenge - let ACME server know challenge is ready",
		Handler: func(ctx context.Context, req *challengeReq) (*acmeRes, error) {
			params := [][2]string{{"profileId", req.ProfileID}, {"authzId", req.AuthzID}, {"challengeId", req.ChallengeID}}
			return h.signed(ctx, params, func(c service.Call, ids []uuid.UUID) (service.Reply, any, string, error) {
				view, reply, err := h.svc.RespondToChallenge(ctx, c, ids[1], ids[2])
				if err != nil {
					return reply, nil, "", err
				}
				return reply, toChallengeBody(*view), "", nil
			})
		},
	})
	route.Register(r, route.Route[applicationProfileReq, directoryResponse]{
		Method: http.MethodGet, Path: "/applications/{applicationId}/profiles/{profileId}/directory",
		OperationID: "getAcmeApplicationDirectory", Tags: tags, RateLimit: route.ReadLimit,
		Description: "ACME Directory - provides URLs for the client to make API calls to",
		Handler: func(ctx context.Context, req *applicationProfileReq) (*directoryResponse, error) {
			return h.directory(ctx, req.ProfileID, req.ApplicationID, true)
		},
	})
	route.Register(r, route.Route[applicationProfileReq, acmeRes]{
		Method: http.MethodPost, Path: "/applications/{applicationId}/profiles/{profileId}/new-account",
		OperationID: "createAcmeApplicationAccount", Tags: tags, RateLimit: route.WriteLimit,
		Description: "ACME New Account - register a new account or find existing one",
		Handler: func(ctx context.Context, req *applicationProfileReq) (*acmeRes, error) {
			return h.newAccount(ctx, req.ProfileID, req.ApplicationID, true)
		},
	})
}

func orderOutcome(view *service.OrderView, reply service.Reply, err error) (service.Reply, any, string, error) {
	if err != nil {
		return reply, nil, "", err
	}
	return reply, toOrderBody(view), "", nil
}

func toChallengeBody(c service.ChallengeView) challengeBody {
	return challengeBody{Type: string(c.Type), URL: c.URL, Status: string(c.Status), Token: c.Token}
}
