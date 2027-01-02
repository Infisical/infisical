package vercel

import (
	"context"
	"net/http"
	"net/url"
	"slices"

	"golang.org/x/sync/errgroup"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

type projectConfig struct {
	App       string `json:"app"`
	Env       string `json:"env"`
	Branch    string `json:"branch"`
	TeamID    string `json:"teamId"`
	Sensitive bool   `json:"sensitive"`
}

type envVar struct {
	ID                   string   `json:"id"`
	Key                  string   `json:"key"`
	Value                string   `json:"value"`
	Type                 string   `json:"type"`
	Target               []string `json:"target"`
	CustomEnvironmentIDs []string `json:"customEnvironmentIds"`
	GitBranch            string   `json:"gitBranch"`
	Comment              string   `json:"comment"`
	ConfigurationID      string   `json:"configurationId"`
}

// merged reports a record that covers more than one environment, which no single sync owns.
func (v envVar) merged() bool { return len(v.Target)+len(v.CustomEnvironmentIDs) > 1 }

type project struct {
	c   *client
	cfg projectConfig
}

func (p *project) url(path string, readParams bool) string {
	q := url.Values{"teamId": {p.cfg.TeamID}}
	if readParams {
		q.Set("decrypt", "true")
		if p.cfg.Branch != "" {
			q.Set("gitBranch", p.cfg.Branch)
		}
	}
	return apiURL + path + "?" + q.Encode()
}

func (p *project) envPath(version string) string {
	return "/" + version + "/projects/" + url.PathEscape(p.cfg.App) + "/env"
}

func (p *project) covers(v envVar) bool {
	if !isDefaultEnvironment(p.cfg.Env) {
		return slices.Contains(v.CustomEnvironmentIDs, p.cfg.Env)
	}
	return slices.Contains(v.Target, p.cfg.Env)
}

func (p *project) matchesScope(v envVar) bool {
	if !p.covers(v) {
		return false
	}
	return p.cfg.Env != envPreview || v.GitBranch == p.cfg.Branch
}

func (p *project) owns(v envVar) bool { return !v.merged() && p.matchesScope(v) }

// list returns the records in the sync's environment, with values only when decrypt is set.
func (p *project) list(ctx context.Context, decrypt bool) ([]envVar, error) {
	var res struct {
		Envs []envVar `json:"envs"`
	}
	err := withRetry(ctx, func() error {
		return p.c.do(ctx, http.MethodGet, p.url(p.envPath("v9"), true), nil, &res)
	})
	if err != nil {
		return nil, readError(err, "")
	}
	var inScope []envVar
	for _, v := range res.Envs {
		if !isDefaultEnvironment(p.cfg.Env) {
			if slices.Contains(v.CustomEnvironmentIDs, p.cfg.Env) {
				inScope = append(inScope, v)
			}
			continue
		}
		if !slices.Contains(v.Target, p.cfg.Env) {
			continue
		}
		if p.cfg.Env == envPreview && p.cfg.Branch != "" && v.GitBranch != "" && v.GitBranch != p.cfg.Branch {
			continue
		}
		inScope = append(inScope, v)
	}
	if !decrypt {
		return inScope, nil
	}
	return p.decrypt(ctx, inScope)
}

// decrypt reads the value of each encrypted record one by one; the list call leaves them encrypted.
func (p *project) decrypt(ctx context.Context, vars []envVar) ([]envVar, error) {
	out := slices.Clone(vars)
	g, ctx := errgroup.WithContext(ctx)
	g.SetLimit(perVariableConcurrency)
	for i, v := range vars {
		if v.Type != "encrypted" {
			continue
		}
		g.Go(func() error {
			err := withRetry(ctx, func() error {
				return p.c.do(ctx, http.MethodGet, p.url(p.envPath("v9")+"/"+url.PathEscape(v.ID), true), nil, &out[i])
			})
			if err != nil {
				return readError(err, v.Key)
			}
			return nil
		})
	}
	return out, g.Wait()
}

type upsertItem struct {
	Key                  string   `json:"key"`
	Value                string   `json:"value"`
	Type                 string   `json:"type"`
	Comment              string   `json:"comment,omitempty"`
	Target               []string `json:"target"`
	CustomEnvironmentIDs []string `json:"customEnvironmentIds"`
	GitBranch            string   `json:"gitBranch,omitempty"`
}

func (p *project) upsert(ctx context.Context, items []upsertItem) error {
	for i := range items {
		items[i].Target, items[i].CustomEnvironmentIDs = []string{}, []string{}
		if isDefaultEnvironment(p.cfg.Env) {
			items[i].Target = []string{p.cfg.Env}
		} else {
			items[i].CustomEnvironmentIDs = []string{p.cfg.Env}
		}
		if p.cfg.Env == envPreview {
			items[i].GitBranch = p.cfg.Branch
		}
	}
	endpoint := apiURL + p.envPath("v10") + "?" + url.Values{"teamId": {p.cfg.TeamID}, "upsert": {"true"}}.Encode()
	failures, err := sendInBatches(ctx, len(items), writeBatchSize, func(lo, hi int) ([]failure, error) {
		var res batchResult
		err := p.c.do(ctx, http.MethodPost, endpoint, items[lo:hi], &res)
		return res.Failed, err
	}, func(i int) string { return items[i].Key })
	if err != nil {
		return err
	}
	permanent := true
	for _, f := range failures {
		if !nonRetryableCodes[f.code()] {
			permanent = false
		}
	}
	return batchError(failures, permanent, "", nil)
}

// delete treats records that are already gone as deleted.
func (p *project) delete(ctx context.Context, vars []envVar) error {
	_, err := sendInBatches(ctx, len(vars), writeBatchSize, func(lo, hi int) ([]failure, error) {
		ids := make([]string, 0, hi-lo)
		for _, v := range vars[lo:hi] {
			ids = append(ids, v.ID)
		}
		err := p.c.do(ctx, http.MethodDelete, p.url(p.envPath("v1"), false), map[string]any{"ids": ids}, nil)
		if provider.StatusOf(err) == http.StatusNotFound {
			return nil, nil
		}
		return nil, err
	}, func(i int) string { return vars[i].Key })
	return err
}

type projectUpdate struct {
	v       envVar
	changes map[string]any
}

func (p *project) update(ctx context.Context, updates []projectUpdate) error {
	g, ctx := errgroup.WithContext(ctx)
	g.SetLimit(perVariableConcurrency)
	for _, u := range updates {
		body := map[string]any{
			"type":                 u.v.Type,
			"target":               nonNil(u.v.Target),
			"customEnvironmentIds": nonNil(u.v.CustomEnvironmentIDs),
		}
		// Vercel refuses a key on a sensitive record's update.
		if u.v.Type != "sensitive" {
			body["key"] = u.v.Key
		}
		if u.v.GitBranch != "" {
			body["gitBranch"] = u.v.GitBranch
		}
		for k, v := range u.changes {
			body[k] = v
		}
		g.Go(func() error {
			err := withRetry(ctx, func() error {
				return p.c.do(ctx, http.MethodPatch, p.url(p.envPath("v9")+"/"+url.PathEscape(u.v.ID), false), body, nil)
			})
			if err != nil {
				return syncError(err, u.v.Key)
			}
			return nil
		})
	}
	return g.Wait()
}

func nonNil(list []string) []string {
	if list == nil {
		return []string{}
	}
	return list
}

func (p *project) sync(ctx context.Context, s *provider.Sync, secrets provider.SecretMap) error {
	current, err := p.list(ctx, false)
	if err != nil {
		return err
	}
	owned := map[string]envVar{}
	for _, v := range current {
		if p.owns(v) {
			owned[v.Key] = v
		}
	}
	typeFor := func(key string) string {
		o, ok := owned[key]
		switch {
		case p.cfg.Sensitive:
			return "sensitive"
		case ok && o.Type != "sensitive":
			return o.Type
		}
		return "encrypted"
	}
	upsertItemFor := func(key string) upsertItem {
		return upsertItem{Key: key, Value: secrets[key].Value, Type: typeFor(key), Comment: owned[key].Comment}
	}

	// Records made by a Vercel integration cannot be upserted over: they are updated by id, or
	// replaced when their sensitivity has to change.
	keys := provider.SortedKeys(secrets)
	type cleared struct {
		v      envVar
		detach bool
	}
	var clearFirst []cleared
	var updatedByID []envVar
	writtenSeparately := map[string]bool{}
	for _, key := range keys {
		o, ok := owned[key]
		if !ok || o.ConfigurationID == "" {
			continue
		}
		writtenSeparately[key] = true
		if (o.Type == "sensitive") != (typeFor(key) == "sensitive") {
			clearFirst = append(clearFirst, cleared{v: o})
		} else {
			updatedByID = append(updatedByID, o)
		}
	}
	for _, v := range current {
		if _, synced := secrets[v.Key]; synced && v.ConfigurationID != "" && v.merged() && p.matchesScope(v) {
			writtenSeparately[v.Key] = true
			clearFirst = append(clearFirst, cleared{v: v, detach: true})
		}
	}

	for lo := 0; lo < len(clearFirst); lo += replacementBatchSize {
		batch := clearFirst[lo:min(lo+replacementBatchSize, len(clearFirst))]
		var deletes []envVar
		var detaches []projectUpdate
		var items []upsertItem
		for _, c := range batch {
			items = append(items, upsertItemFor(c.v.Key))
			if !c.detach {
				deletes = append(deletes, c.v)
				continue
			}
			notOurs := func(env string) bool { return env == p.cfg.Env }
			detaches = append(detaches, projectUpdate{v: c.v, changes: map[string]any{
				"target":               without(c.v.Target, notOurs),
				"customEnvironmentIds": without(c.v.CustomEnvironmentIDs, notOurs),
			}})
		}
		if err := p.delete(ctx, deletes); err != nil {
			return err
		}
		if err := p.update(ctx, detaches); err != nil {
			return err
		}
		if err := p.upsert(ctx, items); err != nil {
			return err
		}
	}

	var rest []upsertItem
	for _, key := range keys {
		if !writtenSeparately[key] {
			rest = append(rest, upsertItemFor(key))
		}
	}
	if err := p.upsert(ctx, rest); err != nil {
		return err
	}

	withValues, err := p.decrypt(ctx, updatedByID)
	if err != nil {
		return err
	}
	var changed []projectUpdate
	for i, v := range updatedByID {
		// A sensitive value cannot be read back, so it is always written.
		if v.Type == "sensitive" || withValues[i].Value != secrets[v.Key].Value {
			changed = append(changed, projectUpdate{v: v, changes: map[string]any{"value": secrets[v.Key].Value}})
		}
	}
	if err := p.update(ctx, changed); err != nil {
		return err
	}

	if s.Options.DisableSecretDeletion {
		return nil
	}
	var stale []envVar
	for _, v := range current {
		if _, synced := secrets[v.Key]; !synced && p.owns(v) && provider.MatchesSchema(v.Key, s.Environment, s.Options.KeySchema) {
			stale = append(stale, v)
		}
	}
	return p.delete(ctx, stale)
}

func (p *project) get(ctx context.Context) (provider.SecretMap, error) {
	vars, err := p.list(ctx, true)
	if err != nil {
		return nil, err
	}
	out := make(provider.SecretMap, len(vars))
	for _, v := range vars {
		out[v.Key] = provider.SecretEntry{Value: v.Value}
	}
	return out, nil
}

func (p *project) remove(ctx context.Context, secrets provider.SecretMap) error {
	vars, err := p.list(ctx, false)
	if err != nil {
		return err
	}
	var synced []envVar
	for _, v := range vars {
		if _, ok := secrets[v.Key]; ok {
			synced = append(synced, v)
		}
	}
	return p.delete(ctx, synced)
}
