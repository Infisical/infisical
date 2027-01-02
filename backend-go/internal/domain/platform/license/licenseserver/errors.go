package licenseserver

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	requestIDHeader = "x-request-id"
	errorName       = "LicenseServerError"
)

func readRequestID(res *http.Response) string {
	if id := res.Header.Get(requestIDHeader); id != "" {
		return id
	}
	return "unknown"
}

func errorMessage(requestID, message string) string {
	return fmt.Sprintf("license-client: [licenseRequestId=%s] %s", requestID, message)
}

// billingErrorMessages words the License Server's refusal codes for the customer.
var billingErrorMessages = map[string]string{
	"commitment_decrease_locked": "Commitments can't be reduced until the final window before your renewal.",
	"cap_exceeded":               "That amount is above the limit available on your plan.",
	"plan_cadence_not_offered":   "Your current plan version doesn't offer this billing option.",
	"product_already_held":       "You already have this product. Remove it before adding it again.",
	"past_due":                   "There's an unpaid invoice on your account. Resolve payment before making changes.",
	"resubscribe_cooldown":       "This product was removed recently. Please wait a bit before resubscribing.",
	"not_self_serve":             "Billing for this organization is managed by our team. Contact sales to make changes.",
	"product_not_trialing":       "Start this product's trial or activate it before setting an annual commitment.",
	"not_an_upgrade":             "This plan isn't an upgrade from your current one. Contact support to switch to it.",
	"product_not_held":           "You don't have this product yet. Add it before changing its plan.",
	"product_trialing":           "You're on a trial of this product. You can change plans once the trial converts.",
	"product_churned":            "This product was canceled. Add it again before changing its plan.",
	"trial_already_used":         "You've already trialed this plan.",
	"trial_already_open":         "A trial for this product is already running.",
	"trial_not_eligible":         "You're already on this plan.",
	"version_moved":              "Prices changed while you were reviewing. Check the new total and try again.",
	"commitment_not_portable":    "Your annual commitment can't move to that plan. Contact sales to switch.",
	"dimension_not_priced":       "That plan doesn't price something you're billed for today. Contact support to switch.",
	"no_payment_method":          "Add a payment method before making this change.",
	"subscription_syncing":       "Your billing details are still syncing. Please try again in a moment.",
	"plan_deprecated":            "This plan is being retired and is no longer available.",
	"no_trial_awaiting_payment":  "There's no trial payment waiting to be completed. It may have already gone through.",
	"change_awaiting_payment":    "You have a payment waiting for your bank's approval. Complete it from the banner above before making another change.",
	"lock_held":                  "Another billing change is in progress. Please try again in a moment.",
}

// responseError turns a non-2xx answer into the error the API returns: a 4xx is the caller's to
// fix and keeps the License Server's reason, anything else is ours.
func responseError(logger *slog.Logger, res *http.Response) error {
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return nil
	}
	requestID := readRequestID(res)
	if res.StatusCode >= 400 && res.StatusCode < 500 {
		var body struct {
			Message string `json:"message"`
			Details struct {
				Code string `json:"code"`
			} `json:"details"`
		}
		raw, _ := io.ReadAll(io.LimitReader(res.Body, maxResponseBytes))
		_ = json.Unmarshal(raw, &body)
		code := body.Details.Code
		message := billingErrorMessages[code]
		if message == "" {
			message = body.Message
		}
		if message == "" {
			message = "Billing request failed"
		}
		loggedCode := code
		if loggedCode == "" {
			loggedCode = "none"
		}
		logger.Warn(errorMessage(requestID, fmt.Sprintf("request rejected [status=%d] [code=%s]", res.StatusCode, loggedCode)))
		refusal := errutil.BadRequest("%s", errorMessage(requestID, message)).WithName(errorName)
		if code != "" {
			refusal = refusal.WithDetails(map[string]string{"code": code})
		}
		return refusal
	}
	logger.Error(errorMessage(requestID, fmt.Sprintf("request failed [status=%d]", res.StatusCode)))
	return errutil.InternalServer("%s", errorMessage(requestID, "Billing service error")).WithName(errorName)
}

// UsageReportError is a usage report the License Server refused.
type UsageReportError struct {
	Status        int
	ServerMessage string
	requestID     string
}

func (e *UsageReportError) Error() string {
	detail := fmt.Sprintf("usage report failed with %d", e.Status)
	if e.ServerMessage != "" {
		detail += ": " + e.ServerMessage
	}
	return errorMessage(e.requestID, detail)
}

func (e *UsageReportError) isLicenseNotFound() bool {
	return e.Status == http.StatusNotFound && strings.Contains(e.ServerMessage, "license not found")
}

func (e *UsageReportError) isDimensionNotPriced() bool {
	return e.Status == http.StatusUnprocessableEntity &&
		strings.Contains(e.ServerMessage, "not priced by any active product on this license")
}
