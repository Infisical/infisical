package models

import "errors"

const (
	PlanReviewMaxResourceChanges = 5_000
	PlanReviewMaxOutputChanges   = 500
	// PlanReviewValueBudgetChars bounds the before and after values of every listed change, together. Past it a
	// change is listed without them.
	PlanReviewValueBudgetChars = 4 * 1024 * 1024
)

// PlanReview is what a run keeps of its plan: the counts, whether an apply is needed, and each change as a reviewer
// is shown it, with sensitive values already replaced. Built once when the plan is uploaded; the full plan document,
// which holds the prior state, the variables and the configuration in clear text, is not kept.
//
// Each resource and output change is a *JSONObject in the engine's snake_case shape, which the API returns as it is.
type PlanReview struct {
	Changes         PlanChanges
	NeedsApply      bool
	ResourceChanges []any
	// Changes past PlanReviewMaxResourceChanges, which the review counts but does not list.
	ResourceChangesOmitted int
	OutputChanges          []any
}

// NewPlanReview bounds the lists to the review's limits.
func NewPlanReview(r PlanReview) *PlanReview {
	if len(r.ResourceChanges) > PlanReviewMaxResourceChanges {
		r.ResourceChanges = r.ResourceChanges[:PlanReviewMaxResourceChanges]
	}
	if len(r.OutputChanges) > PlanReviewMaxOutputChanges {
		r.OutputChanges = r.OutputChanges[:PlanReviewMaxOutputChanges]
	}
	if r.ResourceChanges == nil {
		r.ResourceChanges = []any{}
	}
	if r.OutputChanges == nil {
		r.OutputChanges = []any{}
	}
	return &r
}

var errMalformedPlanReview = errors.New("stored plan review is malformed")

// ParsePlanReview reads a stored review. Reviews stored before resourceChangesOmitted was recorded count nothing
// past the limit.
func ParsePlanReview(raw []byte) (*PlanReview, error) {
	v, err := ParseJSON(raw)
	if err != nil {
		return nil, err
	}
	doc, ok := v.(*JSONObject)
	if !ok {
		return nil, errMalformedPlanReview
	}
	changes, ok := getObject(doc, "changes")
	if !ok {
		return nil, errMalformedPlanReview
	}
	add, ok1 := changes.values["add"].(float64)
	change, ok2 := changes.values["change"].(float64)
	destroy, ok3 := changes.values["destroy"].(float64)
	needsApply, ok4 := doc.values["needsApply"].(bool)
	resourceChanges, ok5 := doc.values["resourceChanges"].([]any)
	outputChanges, ok6 := doc.values["outputChanges"].([]any)
	if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 || !ok6 {
		return nil, errMalformedPlanReview
	}
	omitted := 0
	if o, present := doc.Get("resourceChangesOmitted"); present {
		f, ok := o.(float64)
		if !ok {
			return nil, errMalformedPlanReview
		}
		omitted = int(f)
	}
	return &PlanReview{
		Changes:    PlanChanges{Add: int(add), Change: int(change), Destroy: int(destroy)},
		NeedsApply: needsApply, ResourceChanges: resourceChanges, ResourceChangesOmitted: omitted,
		OutputChanges: outputChanges,
	}, nil
}

// Serialize encodes the review for storage.
func (r *PlanReview) Serialize() []byte {
	changes := NewJSONObject()
	changes.Set("add", float64(r.Changes.Add))
	changes.Set("change", float64(r.Changes.Change))
	changes.Set("destroy", float64(r.Changes.Destroy))
	doc := NewJSONObject()
	doc.Set("changes", changes)
	doc.Set("needsApply", r.NeedsApply)
	doc.Set("resourceChanges", r.ResourceChanges)
	doc.Set("resourceChangesOmitted", float64(r.ResourceChangesOmitted))
	doc.Set("outputChanges", r.OutputChanges)
	return StringifyJSON(doc)
}
