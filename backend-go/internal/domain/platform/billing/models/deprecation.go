package models

import (
	"encoding/json"
	"time"
)

// Deprecation describes something kept for existing customers and closed to new ones. Date is
// formatted for display and DaysLeft is whole days until the sunset; both nil without a date.
type Deprecation struct {
	Reason    string  `json:"reason,omitempty"`
	NextSteps string  `json:"nextSteps,omitempty"`
	Date      *string `json:"date"`
	DaysLeft  *int    `json:"daysLeft"`
}

// deprecationRecord is how a catalog product or plan carries its deprecation.
type deprecationRecord struct {
	Deprecated bool   `json:"deprecated"`
	Reason     string `json:"deprecationReason"`
	NextSteps  string `json:"deprecationNextSteps"`
	// The License Server sends seconds, milliseconds or an ISO string, depending on the server.
	Date json.RawMessage `json:"deprecationDate"`
}

// deprecation is nil when nothing is deprecated. A customer's own contract wording, when given,
// wins over the catalog's.
func (r deprecationRecord) deprecation(now time.Time, contractReason, contractNextSteps string) *Deprecation {
	if !r.Deprecated {
		return nil
	}
	view := &Deprecation{Reason: r.Reason, NextSteps: r.NextSteps}
	if contractReason != "" {
		view.Reason = contractReason
	}
	if contractNextSteps != "" {
		view.NextSteps = contractNextSteps
	}
	if sunset, ok := parseSunset(r.Date); ok {
		date := longFromTime(sunset)
		daysLeft := daysCeil(sunset.Sub(now))
		view.Date, view.DaysLeft = &date, &daysLeft
	}
	return view
}

func parseSunset(raw json.RawMessage) (time.Time, bool) {
	var number float64
	if json.Unmarshal(raw, &number) == nil && len(raw) > 0 && string(raw) != "null" {
		// Under 1e12 is seconds, else milliseconds.
		if number < 1e12 {
			number *= 1000
		}
		return time.UnixMilli(int64(number)).UTC(), true
	}
	var iso string
	if json.Unmarshal(raw, &iso) == nil {
		return parseISO(iso)
	}
	return time.Time{}, false
}
