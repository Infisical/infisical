package models

import (
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	quoteMaxAge = 15 * time.Minute
	// A quote can be dated slightly ahead of this clock.
	quoteMaxSkew = time.Minute
)

// AssertQuoteCurrent refuses a plan change priced at a stale proration date (Unix seconds):
// charging on it would bill a different total than the buyer confirmed. A nil date is a
// confirmation without a quote, which is always current.
func AssertQuoteCurrent(prorationDate *int64, now time.Time) error {
	if prorationDate == nil {
		return nil
	}
	age := time.Duration(now.Unix()-*prorationDate) * time.Second
	if age > quoteMaxAge || age < -quoteMaxSkew {
		return errutil.BadRequest("This quote is no longer current. Review the updated total and confirm again.")
	}
	return nil
}
