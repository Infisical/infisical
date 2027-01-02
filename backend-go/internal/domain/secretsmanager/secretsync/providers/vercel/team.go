package vercel

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/sync/errgroup"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

const (
	sharedUpdateBatchSize = 50
	sharedPageSize        = 50
	sharedMaxPages        = 1000
)

type teamConfig struct {
	TeamID                       string    `json:"teamId"`
	TargetEnvironments           []string  `json:"targetEnvironments"`
	ApplyToAllCustomEnvironments bool      `json:"applyToAllCustomEnvironments"`
	TargetProjects               *[]string `json:"targetProjects"`
	Sensitive                    bool      `json:"sensitive"`
}

// effectiveTargets drops development from a sensitive sync's targets: Vercel has no sensitive
// development variables. nil means the config never set targets.
func (c teamConfig) effectiveTargets() []string {
	if c.TargetEnvironments == nil || !c.Sensitive {
		return c.TargetEnvironments
	}
	return without(c.TargetEnvironments, func(env string) bool { return env == envDevelopment })
}

func (c teamConfig) targetProjects() []string {
	if c.TargetProjects == nil {
		return nil
	}
	return *c.TargetProjects
}

type sharedVar struct {
	ID                           string   `json:"id"`
	Key                          string   `json:"key"`
	Value                        string   `json:"value"`
	Type                         string   `json:"type"`
	Target                       []string `json:"target"`
	ProjectID                    []string `json:"projectId"`
	ApplyToAllCustomEnvironments bool     `json:"applyToAllCustomEnvironments"`
	CreatedAt                    int64    `json:"createdAt"`
}

type team struct {
	c   *client
	cfg teamConfig
}

func (t *team) url(path string, q url.Values) string {
	if q == nil {
		q = url.Values{}
	}
	q.Set("teamId", t.cfg.TeamID)
	return apiURL + "/v1/env" + path + "?" + q.Encode()
}

func (t *team) owns(v sharedVar) bool {
	return setsEqual(v.Target, t.cfg.effectiveTargets()) &&
		setsEqual(v.ProjectID, t.cfg.targetProjects()) &&
		v.ApplyToAllCustomEnvironments == t.cfg.ApplyToAllCustomEnvironments
}

func (t *team) overlaps(v sharedVar) bool {
	for _, target := range v.Target {
		if slices.Contains(t.cfg.effectiveTargets(), target) {
			return true
		}
	}
	return v.ApplyToAllCustomEnvironments && t.cfg.ApplyToAllCustomEnvironments
}

// list pages backwards by creation time. Several variables can share the last millisecond of a
// page, so the next page starts at that millisecond and excludes the ids already seen in it.
func (t *team) list(ctx context.Context) ([]sharedVar, error) {
	var out []sharedVar
	seen := map[string]int{}
	var boundaryAt int64
	var boundaryIDs []string
	for page := 0; page < sharedMaxPages; page++ {
		q := url.Values{"limit": {strconv.Itoa(sharedPageSize)}}
		if boundaryIDs != nil {
			q.Set("until", strconv.FormatInt(boundaryAt+1, 10))
			q.Set("exclude_ids", strings.Join(boundaryIDs, ","))
		}
		var res struct {
			Data       []sharedVar `json:"data"`
			Pagination *struct {
				Next *int64 `json:"next"`
			} `json:"pagination"`
		}
		err := withRetry(ctx, func() error { return t.c.do(ctx, http.MethodGet, t.url("", q), nil, &res) })
		if err != nil {
			return nil, readError(err, "")
		}
		for _, v := range res.Data {
			if i, ok := seen[v.ID]; ok {
				out[i] = v
				continue
			}
			seen[v.ID] = len(out)
			out = append(out, v)
		}
		if res.Pagination == nil || res.Pagination.Next == nil || *res.Pagination.Next == 0 || len(res.Data) == 0 {
			return out, nil
		}
		last := res.Data[len(res.Data)-1].CreatedAt
		var atLast []string
		for _, v := range res.Data {
			if v.CreatedAt == last {
				atLast = append(atLast, v.ID)
			}
		}
		if boundaryIDs != nil && boundaryAt == last {
			atLast = append(boundaryIDs, atLast...)
		}
		boundaryAt, boundaryIDs = last, atLast
	}
	t.c.logger.WarnContext(ctx, fmt.Sprintf("Vercel shared environment variable listing stopped after %d pages", sharedMaxPages),
		"teamId", t.cfg.TeamID, "count", len(out))
	return out, nil
}

func (t *team) decrypt(ctx context.Context, vars []sharedVar) ([]sharedVar, error) {
	out := slices.Clone(vars)
	g, ctx := errgroup.WithContext(ctx)
	g.SetLimit(perVariableConcurrency)
	for i, v := range vars {
		if v.Type != "encrypted" {
			continue
		}
		g.Go(func() error {
			err := withRetry(ctx, func() error {
				return t.c.do(ctx, http.MethodGet, t.url("/"+url.PathEscape(v.ID), nil), nil, &out[i])
			})
			if err != nil {
				return readError(err, v.Key)
			}
			return nil
		})
	}
	return out, g.Wait()
}

type sharedEntry struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

func (t *team) create(ctx context.Context, entries []sharedEntry) error {
	body := map[string]any{"applyToAllCustomEnvironments": t.cfg.ApplyToAllCustomEnvironments, "type": "encrypted"}
	if t.cfg.Sensitive {
		body["type"] = "sensitive"
	}
	if targets := t.cfg.effectiveTargets(); len(targets) > 0 {
		body["target"] = targets
	}
	if t.cfg.TargetProjects != nil {
		body["projectId"] = *t.cfg.TargetProjects
	}
	failures, err := sendInBatches(ctx, len(entries), writeBatchSize, func(lo, hi int) ([]failure, error) {
		body["evs"] = entries[lo:hi]
		var res batchResult
		err := t.c.do(ctx, http.MethodPost, t.url("", nil), body, &res)
		return res.Failed, err
	}, func(i int) string { return entries[i].Key })
	if err != nil {
		return err
	}
	return batchError(failures, true, "create shared env var", nil)
}

type sharedUpdate struct {
	v    sharedVar
	body map[string]any
}

func (t *team) update(ctx context.Context, updates []sharedUpdate, action string) error {
	keyByID := make(map[string]string, len(updates))
	for _, u := range updates {
		keyByID[u.v.ID] = u.v.Key
	}
	failures, err := sendInBatches(ctx, len(updates), sharedUpdateBatchSize, func(lo, hi int) ([]failure, error) {
		byID := map[string]any{}
		for _, u := range updates[lo:hi] {
			byID[u.v.ID] = u.body
		}
		var res batchResult
		err := t.c.do(ctx, http.MethodPatch, t.url("", nil), map[string]any{"updates": byID}, &res)
		return res.Failed, err
	}, func(i int) string { return updates[i].v.Key })
	if err != nil {
		return err
	}
	return batchError(failures, true, action, keyByID)
}

// delete treats variables that are already gone as deleted.
func (t *team) delete(ctx context.Context, vars []sharedVar) error {
	keyByID := make(map[string]string, len(vars))
	for _, v := range vars {
		keyByID[v.ID] = v.Key
	}
	failures, err := sendInBatches(ctx, len(vars), writeBatchSize, func(lo, hi int) ([]failure, error) {
		ids := make([]string, 0, hi-lo)
		for _, v := range vars[lo:hi] {
			ids = append(ids, v.ID)
		}
		var res batchResult
		err := t.c.do(ctx, http.MethodDelete, t.url("", nil), map[string]any{"ids": ids}, &res)
		return res.Failed, err
	}, func(i int) string { return vars[i].Key })
	if err != nil {
		return err
	}
	var real []failure
	for _, f := range failures {
		if f.code() != "id_not_found" {
			real = append(real, f)
		}
	}
	return batchError(real, true, "delete shared env var", keyByID)
}

// detachBody removes the sync's environments from a variable that also covers others; nil when
// nothing would be left, so the variable is replaced instead.
func (t *team) detachBody(v sharedVar) map[string]any {
	ours := t.cfg.effectiveTargets()
	target := without(v.Target, func(env string) bool { return slices.Contains(ours, env) })
	applyAll := v.ApplyToAllCustomEnvironments && !t.cfg.ApplyToAllCustomEnvironments
	if len(target) == 0 && !applyAll {
		return nil
	}
	return map[string]any{"target": target, "applyToAllCustomEnvironments": applyAll}
}

func (t *team) assertSensitiveHasTarget(key string) error {
	if t.cfg.Sensitive && !t.cfg.ApplyToAllCustomEnvironments && len(t.cfg.effectiveTargets()) == 0 {
		return &provider.Error{
			SecretKey: key,
			Permanent: true,
			Message:   sensitiveDevelopmentMessage + " Add another target environment or disable Sensitive.",
		}
	}
	return nil
}

func (t *team) sync(ctx context.Context, s *provider.Sync, secrets provider.SecretMap) error {
	all, err := t.list(ctx)
	if err != nil {
		return err
	}
	byKey := map[string][]sharedVar{}
	for _, v := range all {
		byKey[v.Key] = append(byKey[v.Key], v)
	}

	type creation struct {
		entry    sharedEntry
		replaced []sharedVar
	}
	var detaches, valueUpdates []sharedUpdate
	var replacements, creates []creation
	var deletesBeforeUpdate []sharedVar
	for _, key := range provider.SortedKeys(secrets) {
		records := byKey[key]
		var owned *sharedVar
		for i := range records {
			if t.owns(records[i]) {
				owned = &records[i]
				break
			}
		}
		var replaced []sharedVar
		for _, r := range records {
			if (owned != nil && r.ID == owned.ID) || !t.overlaps(r) {
				continue
			}
			if body := t.detachBody(r); body != nil {
				detaches = append(detaches, sharedUpdate{v: r, body: body})
			} else {
				replaced = append(replaced, r)
			}
		}
		if err := t.assertSensitiveHasTarget(key); err != nil {
			return err
		}
		entry := sharedEntry{Key: key, Value: secrets[key].Value}
		// Vercel cannot turn a sensitive variable back into a readable one; it is recreated.
		if owned == nil || (owned.Type == "sensitive" && !t.cfg.Sensitive) {
			if owned != nil {
				replaced = append(replaced, *owned)
			}
			if len(replaced) > 0 {
				replacements = append(replacements, creation{entry: entry, replaced: replaced})
			} else {
				creates = append(creates, creation{entry: entry})
			}
			continue
		}
		deletesBeforeUpdate = append(deletesBeforeUpdate, replaced...)
		body := map[string]any{"value": entry.Value, "applyToAllCustomEnvironments": t.cfg.ApplyToAllCustomEnvironments}
		if owned.Type != "sensitive" && t.cfg.Sensitive {
			body["type"] = "sensitive"
		}
		if targets := t.cfg.effectiveTargets(); targets != nil {
			body["target"] = targets
		}
		if t.cfg.TargetProjects != nil {
			body["projectId"] = *t.cfg.TargetProjects
		}
		valueUpdates = append(valueUpdates, sharedUpdate{v: *owned, body: body})
	}

	if err := t.update(ctx, detaches, "detach scope from shared env var"); err != nil {
		return err
	}
	for lo := 0; lo < len(replacements); lo += replacementBatchSize {
		batch := replacements[lo:min(lo+replacementBatchSize, len(replacements))]
		var old []sharedVar
		var entries []sharedEntry
		for _, r := range batch {
			old = append(old, r.replaced...)
			entries = append(entries, r.entry)
		}
		if err := t.delete(ctx, old); err != nil {
			return err
		}
		if err := t.create(ctx, entries); err != nil {
			return err
		}
	}
	var entries []sharedEntry
	for _, c := range creates {
		entries = append(entries, c.entry)
	}
	if err := t.create(ctx, entries); err != nil {
		return err
	}
	if err := t.delete(ctx, deletesBeforeUpdate); err != nil {
		return err
	}
	if err := t.update(ctx, valueUpdates, "update shared env var"); err != nil {
		return err
	}

	if s.Options.DisableSecretDeletion {
		return nil
	}
	var stale []sharedVar
	for _, v := range all {
		if _, synced := secrets[v.Key]; !synced && t.owns(v) && provider.MatchesSchema(v.Key, s.Environment, s.Options.KeySchema) {
			stale = append(stale, v)
		}
	}
	return t.delete(ctx, stale)
}

func (t *team) get(ctx context.Context) (provider.SecretMap, error) {
	all, err := t.list(ctx)
	if err != nil {
		return nil, err
	}
	all, err = t.decrypt(ctx, all)
	if err != nil {
		return nil, err
	}
	out := provider.SecretMap{}
	for _, v := range all {
		if t.owns(v) {
			out[v.Key] = provider.SecretEntry{Value: v.Value}
		}
	}
	return out, nil
}

func (t *team) remove(ctx context.Context, secrets provider.SecretMap) error {
	all, err := t.list(ctx)
	if err != nil {
		return err
	}
	var synced []sharedVar
	for _, v := range all {
		if _, ok := secrets[v.Key]; ok && t.owns(v) {
			synced = append(synced, v)
		}
	}
	return t.delete(ctx, synced)
}
