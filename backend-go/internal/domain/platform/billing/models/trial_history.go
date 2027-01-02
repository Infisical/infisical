package models

import (
	"encoding/json"
	"fmt"
	"time"
)

// Trial is one past or current trial, as the billing page shows it.
type Trial struct {
	ProductKey   string  `json:"productKey"`
	PlanTier     *string `json:"planTier"`
	BasePlanTier *string `json:"basePlanTier"`
	Outcome      string  `json:"outcome"`
	EndedReason  *string `json:"endedReason"`
	EndedDetail  *string `json:"endedDetail"`
	EndedAt      *string `json:"endedAt"`
	EndedDaysAgo *int    `json:"endedDaysAgo"`
}

// TrialHistory is the org's trials as the License Server reports them.
type TrialHistory []Trial

// ParseTrialHistory reads the License Server's {trials: [...]} record.
func ParseTrialHistory(raw json.RawMessage, now time.Time) (TrialHistory, error) {
	var record struct {
		Trials []struct {
			ProductKey  *string  `json:"product_key"`
			PlanKey     *string  `json:"plan_key"`
			BasePlanKey *string  `json:"base_plan_key"`
			Outcome     *string  `json:"outcome"`
			EndedReason *string  `json:"ended_reason"`
			EndedDetail *string  `json:"ended_detail"`
			EndedAt     *float64 `json:"ended_at"`
		} `json:"trials"`
	}
	if err := json.Unmarshal(raw, &record); err != nil {
		return nil, fmt.Errorf("models.ParseTrialHistory: %w", err)
	}
	history := make(TrialHistory, 0, len(record.Trials))
	for _, trial := range record.Trials {
		if trial.ProductKey == nil || trial.Outcome == nil {
			return nil, fmt.Errorf("models.ParseTrialHistory: a trial needs product_key and outcome")
		}
		history = append(history, Trial{
			ProductKey: *trial.ProductKey, PlanTier: trial.PlanKey, BasePlanTier: trial.BasePlanKey,
			Outcome: *trial.Outcome, EndedReason: trial.EndedReason, EndedDetail: trial.EndedDetail,
			EndedAt: LongDate(trial.EndedAt), EndedDaysAgo: DaysSince(trial.EndedAt, now),
		})
	}
	return history, nil
}

// ProductKeys lists each product trialled at least once.
func (h TrialHistory) ProductKeys() []string {
	keys := []string{}
	for _, trial := range h {
		keys = appendUnique(keys, trial.ProductKey)
	}
	return keys
}
