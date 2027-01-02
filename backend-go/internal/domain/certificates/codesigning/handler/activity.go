package handler

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var maxSignerIDsMessage = "Provide up to " + strconv.Itoa(models.MaxActivitySigners) + " signer IDs"

type activityTrendReq struct {
	ProjectID *string `query:"projectId"`
	Range     string  `query:"range" default:"30d" enum:"7d,30d,6m" validate:"oneof=7d 30d 6m"`
	SignerID  *string `query:"signerId" validate:"omitempty,uuid"`
	SignerIDs *string `query:"signerIds" doc:"Comma-separated signer IDs to limit the activity to, up to 7."`
}

type activityPeriodJSON struct {
	Period  string `json:"period"`
	Success int    `json:"success"`
	Failed  int    `json:"failed"`
}

type activityTrendRes struct {
	Periods []activityPeriodJSON `json:"periods"`
}

type activityBySignerReq struct {
	ProjectID      *string `query:"projectId"`
	Range          string  `query:"range" default:"30d" enum:"7d,30d,6m" validate:"oneof=7d 30d 6m" doc:"Defaults to 30d."`
	SignerIDs      *string `query:"signerIds" doc:"Comma-separated signer IDs to limit the activity to, up to 7."`
	OrderBy        string  `query:"orderBy" default:"total" enum:"total,failed" validate:"oneof=total failed" doc:"Orders signers by total operations or by failed operations. Defaults to total."`
	OrderDirection string  `query:"orderDirection" default:"desc" enum:"asc,desc" validate:"oneof=asc desc" doc:"Defaults to desc. The first signers in this order are charted."`
}

type signerTotalJSON struct {
	SignerID   string `json:"signerId" doc:"The signer ID."`
	SignerName string `json:"signerName" doc:"The signer name."`
	Success    int    `json:"success" doc:"Successful operations in the range."`
	Failed     int    `json:"failed" doc:"Failed or denied operations in the range."`
}

type chartedPeriodJSON struct {
	Period       string         `json:"period" doc:"YYYY-MM-DD for 7d and 30d, YYYY-MM for 6m."`
	SignerCounts map[string]int `json:"signerCounts" doc:"Operations per charted signer: every requested signer when signerIds is set, otherwise all when 7 or fewer, else the first 6."`
	OtherCount   int            `json:"otherCount" doc:"Operations for signers that are not charted."`
}

type activityBySignerRes struct {
	SignerTotals []signerTotalJSON   `json:"signerTotals" doc:"Every readable signer, or every requested signer when signerIds is set, including signers with no operations, in orderBy and orderDirection order."`
	Periods      []chartedPeriodJSON `json:"periods"`
}

func (h *Handler) registerActivity(r *route.Router) {
	route.Register(r, route.Route[activityTrendReq, activityTrendRes]{
		Method: http.MethodGet, Path: "/activity-trend",
		OperationID: "getSigningActivityTrend", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth, Hidden: true,
		Description: "Get signing operation counts per period across the signers the caller can read",
		Validate: func(_ context.Context, req *activityTrendReq) error {
			_, err := parseSignerIDs(req.SignerIDs)
			return err
		},
		Handler: func(ctx context.Context, req *activityTrendReq) (*activityTrendRes, error) {
			actor, projectID, err := h.actor(ctx, req.ProjectID)
			if err != nil {
				return nil, err
			}
			requested, _ := parseSignerIDs(req.SignerIDs)
			if requested == nil && req.SignerID != nil {
				requested = []uuid.UUID{uuid.MustParse(*req.SignerID)}
			}
			periods, err := h.svc.ActivityTrend(ctx, actor, projectID, models.ActivityRange(req.Range), requested)
			if err != nil {
				return nil, err
			}
			res := &activityTrendRes{Periods: make([]activityPeriodJSON, len(periods))}
			for i, p := range periods {
				res.Periods[i] = activityPeriodJSON{Period: p.Period, Success: p.Success, Failed: p.Failed}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[activityBySignerReq, activityBySignerRes]{
		Method: http.MethodGet, Path: "/activity-by-signer",
		OperationID: "getSigningActivityBySigner", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth, Hidden: true,
		Description: "Get signing operation totals and per-period counts by signer, across the signers the caller can read",
		Validate: func(_ context.Context, req *activityBySignerReq) error {
			_, err := parseSignerIDs(req.SignerIDs)
			return err
		},
		Handler: func(ctx context.Context, req *activityBySignerReq) (*activityBySignerRes, error) {
			actor, projectID, err := h.actor(ctx, req.ProjectID)
			if err != nil {
				return nil, err
			}
			requested, _ := parseSignerIDs(req.SignerIDs)
			activity, err := h.svc.ActivityBySigner(ctx, actor, projectID, models.ActivityRange(req.Range), requested,
				models.ActivityOrderBy(req.OrderBy), req.OrderDirection == "desc")
			if err != nil {
				return nil, err
			}
			res := &activityBySignerRes{
				SignerTotals: make([]signerTotalJSON, len(activity.SignerTotals)),
				Periods:      make([]chartedPeriodJSON, len(activity.Periods)),
			}
			for i, t := range activity.SignerTotals {
				res.SignerTotals[i] = signerTotalJSON{SignerID: t.SignerID.String(), SignerName: t.SignerName, Success: t.Success, Failed: t.Failed}
			}
			for i, p := range activity.Periods {
				counts := make(map[string]int, len(p.SignerCounts))
				for id, n := range p.SignerCounts {
					counts[id.String()] = n
				}
				res.Periods[i] = chartedPeriodJSON{Period: p.Period, SignerCounts: counts, OtherCount: p.OtherCount}
			}
			return res, nil
		},
	})
}

// parseSignerIDs reads a comma-separated list of distinct signer IDs; nil when the parameter is absent.
func parseSignerIDs(raw *string) ([]uuid.UUID, error) {
	if raw == nil {
		return nil, nil
	}
	if len(*raw) > models.MaxActivitySigners*40 {
		return nil, errutil.Invalid(maxSignerIDsMessage, "signerIds")
	}
	seen := map[string]bool{}
	var ids []uuid.UUID
	for i, part := range strings.Split(*raw, ",") {
		part = strings.ToLower(strings.TrimSpace(part))
		if seen[part] {
			continue
		}
		seen[part] = true
		id, err := uuid.Parse(part)
		if err != nil || len(part) != 36 {
			return nil, errutil.Invalid("Invalid uuid", "signerIds", i)
		}
		ids = append(ids, id)
	}
	if len(ids) > models.MaxActivitySigners {
		return nil, errutil.Invalid(maxSignerIDsMessage, "signerIds")
	}
	return ids, nil
}
