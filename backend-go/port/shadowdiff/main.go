// Command shadowdiff is a differential proxy: every request goes to the TypeScript backend
// (whose response the client gets) and, translated, to the Go backend. The two responses are
// compared after normalizing values that legitimately differ (generated IDs, tokens,
// timestamps, request IDs), and each mismatch is appended to a JSONL report.
//
// Generated values are learned, not ignored: when both sides return different IDs or tokens at
// the same JSON position, the pair is recorded and later requests carrying the TS value are
// rewritten to the Go value before reaching Go. That lets any client (blackbox suite, frontend,
// CLI) drive both backends through one stateful flow.
//
//	shadowdiff -listen :8080 -ts http://127.0.0.1:4100 -go http://127.0.0.1:4200 -report diffs.jsonl
//
// GET /__shadow/summary returns counts per route.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

var (
	uuidRe  = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	timeRe  = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$`)
	tokenRe = regexp.MustCompile(`^[A-Za-z0-9+/=_.\-]{16,}$`)
	idInStr = regexp.MustCompile(`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+|[A-Za-z0-9._\-]{24,}`)
)

// volatileKeys hold values expected to differ per run and never carried in later requests.
var volatileKeys = map[string]bool{"reqId": true, "createdAt": true, "updatedAt": true, "expiresAt": true, "lastUsed": true}

type mapping struct {
	mu     sync.RWMutex
	tsToGo map[string]string
}

func (m *mapping) learn(ts, goV string) {
	if ts == goV || len(ts) < 8 {
		return
	}
	m.mu.Lock()
	m.tsToGo[ts] = goV
	m.mu.Unlock()
}

// translate rewrites every learned TS value inside s to its Go counterpart.
func (m *mapping) translate(s string) string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if len(m.tsToGo) == 0 {
		return s
	}
	return idInStr.ReplaceAllStringFunc(s, func(v string) string {
		if g, ok := m.tsToGo[v]; ok {
			return g
		}
		// a bearer token, path segment or cookie may embed a mapped value
		for ts, g := range m.tsToGo {
			if len(ts) >= 24 && strings.Contains(v, ts) {
				v = strings.ReplaceAll(v, ts, g)
			}
		}
		return v
	})
}

type diff struct {
	Time     time.Time `json:"time"`
	Method   string    `json:"method"`
	Route    string    `json:"route"`
	Path     string    `json:"path"`
	TSStatus int       `json:"tsStatus"`
	GoStatus int       `json:"goStatus"`
	Problems []string  `json:"problems"`
	TSBody   string    `json:"tsBody,omitempty"`
	GoBody   string    `json:"goBody,omitempty"`
}

type stat struct{ Total, Match, Mismatch int }

type proxy struct {
	ts, goURL *url.URL
	client    *http.Client
	m         *mapping
	mu        sync.Mutex
	report    *os.File
	stats     map[string]*stat
}

var routeNorm = regexp.MustCompile(`/[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}|/\d+(/|$)`)

func routeKey(method, path string) string {
	return method + " " + routeNorm.ReplaceAllString(path, "/{id}$1")
}

func (p *proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/__shadow/summary" {
		p.summary(w)
		return
	}
	body, _ := io.ReadAll(r.Body)
	tsStatus, tsHdr, tsBody, err := p.send(p.ts, r, r.URL.RequestURI(), body, r.Header)
	if err != nil {
		http.Error(w, "shadowdiff: ts backend: "+err.Error(), http.StatusBadGateway)
		return
	}
	goHdrIn := r.Header.Clone()
	for k, vs := range goHdrIn {
		for i := range vs {
			vs[i] = p.m.translate(vs[i])
		}
		goHdrIn[k] = vs
	}
	goStatus, goHdr, goBody, goErr := p.send(p.goURL, r, p.m.translate(r.URL.RequestURI()), []byte(p.m.translate(string(body))), goHdrIn)

	for k, vs := range tsHdr {
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(tsStatus)
	_, _ = w.Write(tsBody)

	var problems []string
	if goErr != nil {
		problems = []string{"go backend unreachable: " + goErr.Error()}
	} else {
		problems = p.compare(tsStatus, tsHdr, tsBody, goStatus, goHdr, goBody)
	}
	p.record(r, tsStatus, goStatus, tsBody, goBody, problems)
}

func (p *proxy) send(base *url.URL, in *http.Request, uri string, body []byte, hdr http.Header) (int, http.Header, []byte, error) {
	req, err := http.NewRequestWithContext(in.Context(), in.Method, base.String()+uri, bytes.NewReader(body))
	if err != nil {
		return 0, nil, nil, err
	}
	req.Header = hdr.Clone()
	req.Header.Del("Accept-Encoding")
	req.Host = base.Host
	resp, err := p.client.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, b, err
}

func (p *proxy) compare(tsS int, tsH http.Header, tsB []byte, goS int, goH http.Header, goB []byte) []string {
	var out []string
	if tsS != goS {
		out = append(out, fmt.Sprintf("status %d != %d", tsS, goS))
	}
	ct := func(h http.Header) string { return strings.TrimSpace(strings.Split(h.Get("Content-Type"), ";")[0]) }
	if ct(tsH) != ct(goH) {
		out = append(out, fmt.Sprintf("content-type %q != %q", ct(tsH), ct(goH)))
	}
	for _, c := range tsH.Values("Set-Cookie") {
		name := strings.SplitN(c, "=", 2)[0]
		found := false
		for _, g := range goH.Values("Set-Cookie") {
			if strings.SplitN(g, "=", 2)[0] == name {
				found = true
				p.m.learn(cookieVal(c), cookieVal(g))
			}
		}
		if !found {
			out = append(out, "missing Set-Cookie "+name)
		}
	}
	var tv, gv any
	tErr, gErr := json.Unmarshal(tsB, &tv), json.Unmarshal(goB, &gv)
	switch {
	case tErr != nil && gErr != nil:
		if !bytes.Equal(tsB, goB) && ct(tsH) != "text/html" {
			out = append(out, fmt.Sprintf("non-JSON body differs (%d vs %d bytes)", len(tsB), len(goB)))
		}
	case tErr != nil || gErr != nil:
		out = append(out, "one body is JSON and the other is not")
	default:
		p.walk("$", "", tv, gv, &out)
	}
	return out
}

func cookieVal(c string) string {
	kv := strings.SplitN(strings.SplitN(c, ";", 2)[0], "=", 2)
	if len(kv) < 2 {
		return ""
	}
	return kv[1]
}

func (p *proxy) walk(path, key string, t, g any, out *[]string) {
	if len(*out) > 50 {
		return
	}
	switch tv := t.(type) {
	case map[string]any:
		gm, ok := g.(map[string]any)
		if !ok {
			*out = append(*out, fmt.Sprintf("%s: object vs %T", path, g))
			return
		}
		keys := map[string]bool{}
		for k := range tv {
			keys[k] = true
		}
		for k := range gm {
			keys[k] = true
		}
		sorted := make([]string, 0, len(keys))
		for k := range keys {
			sorted = append(sorted, k)
		}
		sort.Strings(sorted)
		for _, k := range sorted {
			a, aok := tv[k]
			b, bok := gm[k]
			switch {
			case !bok:
				*out = append(*out, fmt.Sprintf("%s.%s: missing in Go", path, k))
			case !aok:
				*out = append(*out, fmt.Sprintf("%s.%s: extra in Go", path, k))
			default:
				p.walk(path+"."+k, k, a, b, out)
			}
		}
	case []any:
		ga, ok := g.([]any)
		if !ok {
			*out = append(*out, fmt.Sprintf("%s: array vs %T", path, g))
			return
		}
		if len(tv) != len(ga) {
			*out = append(*out, fmt.Sprintf("%s: length %d != %d", path, len(tv), len(ga)))
		}
		for i := 0; i < len(tv) && i < len(ga); i++ {
			p.walk(fmt.Sprintf("%s[%d]", path, i), key, tv[i], ga[i], out)
		}
	case string:
		gs, ok := g.(string)
		if !ok {
			*out = append(*out, fmt.Sprintf("%s: string vs %T", path, g))
			return
		}
		if tv == gs || volatileKeys[key] || (timeRe.MatchString(tv) && timeRe.MatchString(gs)) {
			return
		}
		if (uuidRe.MatchString(tv) && uuidRe.MatchString(gs)) || (tokenRe.MatchString(tv) && tokenRe.MatchString(gs) && len(tv) >= 20) {
			p.m.learn(tv, gs)
			return
		}
		if p.m.translate(tv) == gs {
			return
		}
		*out = append(*out, fmt.Sprintf("%s: %q != %q", path, clip(tv), clip(gs)))
	default:
		if fmt.Sprint(t) != fmt.Sprint(g) && !volatileKeys[key] {
			*out = append(*out, fmt.Sprintf("%s: %v != %v", path, t, g))
		}
	}
}

func clip(s string) string {
	if len(s) > 80 {
		return s[:80] + "..."
	}
	return s
}

func (p *proxy) record(r *http.Request, tsS, goS int, tsB, goB []byte, problems []string) {
	key := routeKey(r.Method, r.URL.Path)
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.stats[key]
	if s == nil {
		s = &stat{}
		p.stats[key] = s
	}
	s.Total++
	if len(problems) == 0 {
		s.Match++
		return
	}
	s.Mismatch++
	d := diff{Time: time.Now(), Method: r.Method, Route: key, Path: r.URL.Path, TSStatus: tsS, GoStatus: goS, Problems: problems,
		TSBody: clip2(tsB), GoBody: clip2(goB)}
	b, _ := json.Marshal(d)
	_, _ = p.report.Write(append(b, '\n'))
}

func clip2(b []byte) string {
	if len(b) > 2000 {
		return string(b[:2000]) + "..."
	}
	return string(b)
}

func (p *proxy) summary(w http.ResponseWriter) {
	p.mu.Lock()
	defer p.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(p.stats)
}

func main() {
	listen := flag.String("listen", ":8080", "listen address")
	tsFlag := flag.String("ts", "http://127.0.0.1:4100", "TypeScript backend base URL")
	goFlag := flag.String("go", "http://127.0.0.1:4200", "Go backend base URL")
	reportPath := flag.String("report", "shadowdiff.jsonl", "JSONL mismatch report")
	flag.Parse()
	tsU, err := url.Parse(*tsFlag)
	if err != nil {
		log.Fatal(err)
	}
	goU, err := url.Parse(*goFlag)
	if err != nil {
		log.Fatal(err)
	}
	f, err := os.OpenFile(*reportPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		log.Fatal(err)
	}
	p := &proxy{ts: tsU, goURL: goU, report: f, stats: map[string]*stat{}, m: &mapping{tsToGo: map[string]string{}},
		client: &http.Client{Timeout: 2 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	log.Printf("shadowdiff listening on %s (ts=%s go=%s)", *listen, tsU, goU)
	srv := &http.Server{Addr: *listen, Handler: p, ReadHeaderTimeout: 30 * time.Second}
	log.Fatal(srv.ListenAndServe())
}
