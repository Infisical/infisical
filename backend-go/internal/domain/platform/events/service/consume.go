package service

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"

	"github.com/infisical/api/internal/domain/platform/events/models"
)

// DecodePayload reads an event's data into v. A payload the consumer cannot
// read is a bug at the emit site, so the returned result fails the event for
// good rather than retrying it; label names the payload in the error.
func DecodePayload(event Event, v any, label string) (failure *models.Result) {
	if err := json.Unmarshal(event.Data, v); err != nil {
		return &models.Result{
			EventID: event.ID, Status: models.ResultFailed,
			Error: fmt.Sprintf("Unreadable %s payload: %s", label, err.Error()),
		}
	}
	return nil
}

// HandleFunc handles one event. An error retries that event alone.
type HandleFunc func(ctx context.Context, event Event) (models.Result, error)

// RunSerially handles one event at a time, so two events for the same
// resource never race, and a failure costs only that event a retry instead of
// the whole batch.
func RunSerially(ctx context.Context, events []Event, handle HandleFunc) []models.Result {
	results := make([]models.Result, 0, len(events))
	for _, event := range events {
		result, err := handleOne(ctx, event, handle)
		if err != nil {
			result = models.Result{EventID: event.ID, Status: models.ResultRetry, Error: err.Error()}
		}
		results = append(results, result)
	}
	return results
}

func handleOne(ctx context.Context, event Event, handle HandleFunc) (result models.Result, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("%v", recovered)
		}
	}()
	return handle(ctx, event)
}

// RunConcurrentlyByKey handles events that share a key serially and different
// keys in parallel, at most concurrency at once, so one slow tenant cannot
// hold up the batch. An event whose key is empty runs on its own.
func RunConcurrentlyByKey(ctx context.Context, events []Event, concurrency int, keyOf func(Event) string, handle HandleFunc) []models.Result {
	var groups [][]Event
	indexByKey := map[string]int{}
	for _, event := range events {
		key := keyOf(event)
		if key == "" {
			key = "event:" + event.ID.String()
		}
		if index, seen := indexByKey[key]; seen {
			groups[index] = append(groups[index], event)
			continue
		}
		indexByKey[key] = len(groups)
		groups = append(groups, []Event{event})
	}

	groupResults := make([][]models.Result, len(groups))
	slots := make(chan struct{}, max(concurrency, 1))
	var running sync.WaitGroup
	for i, group := range groups {
		slots <- struct{}{}
		running.Go(func() {
			defer func() { <-slots }()
			groupResults[i] = RunSerially(ctx, group, handle)
		})
	}
	running.Wait()

	results := make([]models.Result, 0, len(events))
	for _, group := range groupResults {
		results = append(results, group...)
	}
	return results
}
