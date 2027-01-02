package store

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// The layout ClickHouse reads and prints a DateTime64(6) in.
const clickHouseTimeLayout = "2006-01-02 15:04:05.000000"

// Keys are inlined nowhere, but an unsafe one is still dropped from the filter, as TypeScript does.
var safeMetadataKey = regexp.MustCompile(`^[a-zA-Z0-9_.\-]+$`)

// ClickHouseConfig is how the audit log table is reached over ClickHouse's HTTP interface.
type ClickHouseConfig struct {
	// URL is CLICKHOUSE_URL: http(s)://[user:password@]host:port[/database].
	URL       string
	TableName string
	// InsertSettings are ClickHouse settings applied to every insert (CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS).
	InsertSettings map[string]string
}

// ClickHouse is the audit log table in ClickHouse. Its ReplacingMergeTree drops rows repeating an
// id, so a retried batch is safe.
type ClickHouse struct {
	logger   *slog.Logger
	client   *http.Client
	endpoint string
	user     string
	password string
	database string
	table    string
	insert   map[string]string
}

var tableNamePattern = regexp.MustCompile(`^[a-zA-Z0-9_.]+$`)

// NewClickHouse refuses a URL it cannot read and a table name that cannot be inlined in SQL.
func NewClickHouse(logger *slog.Logger, client *http.Client, cfg ClickHouseConfig) (*ClickHouse, error) {
	parsed, err := url.Parse(cfg.URL)
	if err != nil || parsed.Host == "" {
		return nil, errors.New("CLICKHOUSE_URL is not a valid URL")
	}
	if !tableNamePattern.MatchString(cfg.TableName) {
		return nil, fmt.Errorf("ClickHouse audit log table name %q is not a plain identifier", cfg.TableName)
	}
	store := &ClickHouse{
		logger:   logger.With(slog.String("store", "auditlog-clickhouse")),
		client:   client,
		endpoint: parsed.Scheme + "://" + parsed.Host + "/",
		database: strings.Trim(parsed.Path, "/"),
		table:    cfg.TableName,
		insert:   cfg.InsertSettings,
	}
	if parsed.User != nil {
		store.user = parsed.User.Username()
		store.password, _ = parsed.User.Password()
	}
	return store, nil
}

func (s *ClickHouse) Backend() models.Backend { return models.BackendClickHouse }

// ParseClickHouseSettings reads CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS, a JSON object of settings.
// Empty means the defaults the TypeScript backend inserts with.
func ParseClickHouseSettings(raw string) (map[string]string, error) {
	if strings.TrimSpace(raw) == "" {
		return map[string]string{"async_insert": "1", "wait_for_async_insert": "0", "date_time_input_format": "best_effort"}, nil
	}
	var values map[string]any
	if err := json.Unmarshal([]byte(raw), &values); err != nil {
		return nil, fmt.Errorf("CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS is not a JSON object: %w", err)
	}
	settings := make(map[string]string, len(values))
	for name, value := range values {
		switch v := value.(type) {
		case string:
			settings[name] = v
		case bool:
			settings[name] = map[bool]string{true: "1", false: "0"}[v]
		case float64:
			settings[name] = strconv.FormatFloat(v, 'f', -1, 64)
		default:
			return nil, fmt.Errorf("CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS: setting %q must be a string, number or boolean", name)
		}
	}
	return settings, nil
}

// statement is one query: its text, bound parameters and settings.
type statement struct {
	query    string
	params   map[string]string
	settings map[string]string
	body     io.Reader
}

// run sends the statement and returns the response body on a 200. The caller closes it.
func (s *ClickHouse) run(ctx context.Context, st statement) (io.ReadCloser, error) {
	values := url.Values{}
	values.Set("query", st.query)
	if s.database != "" {
		values.Set("database", s.database)
	}
	for name, value := range st.settings {
		values.Set(name, value)
	}
	for name, value := range st.params {
		values.Set("param_"+name, value)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.endpoint+"?"+values.Encode(), st.body)
	if err != nil {
		return nil, err
	}
	if s.user != "" {
		req.Header.Set("X-ClickHouse-User", s.user)
		req.Header.Set("X-ClickHouse-Key", s.password)
	}
	res, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		defer res.Body.Close()                                  //nolint:errcheck // nothing to do about a failed close of an error response
		detail, _ := io.ReadAll(io.LimitReader(res.Body, 4096)) //nolint:errcheck // best effort: the status is the error
		return nil, fmt.Errorf("clickhouse responded %d: %s", res.StatusCode, strings.TrimSpace(string(detail)))
	}
	return res.Body, nil
}

type clickHouseInsertRow struct {
	ID            string `json:"id"`
	Actor         string `json:"actor"`
	ActorMetadata string `json:"actorMetadata"`
	IPAddress     string `json:"ipAddress"`
	EventType     string `json:"eventType"`
	EventMetadata string `json:"eventMetadata"`
	UserAgent     string `json:"userAgent"`
	UserAgentType string `json:"userAgentType"`
	CreatedAt     string `json:"createdAt"`
	OrgID         string `json:"orgId"`
	ProjectID     string `json:"projectId"`
	ExpiresAt     string `json:"expiresAt"`
}

func (s *ClickHouse) InsertBatch(ctx context.Context, logs []*models.Log) error {
	if len(logs) == 0 {
		return nil
	}
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	for _, log := range logs {
		actorMetadata, err := json.Marshal(log.ActorMetadata)
		if err != nil {
			return fmt.Errorf("encode actor metadata of audit log %s: %w", log.ID, err)
		}
		eventMetadata, err := json.Marshal(log.EventMetadata)
		if err != nil {
			return fmt.Errorf("encode event metadata of audit log %s: %w", log.ID, err)
		}
		if err := encoder.Encode(clickHouseInsertRow{
			ID: log.ID, Actor: log.Actor, ActorMetadata: string(actorMetadata), IPAddress: log.IPAddress,
			EventType: log.EventType, EventMetadata: string(eventMetadata), UserAgent: log.UserAgent,
			UserAgentType: log.UserAgentType, OrgID: log.OrgID, ProjectID: log.ProjectID,
			CreatedAt: log.CreatedAt.UTC().Format(clickHouseTimeLayout),
			ExpiresAt: log.ExpiresAt.UTC().Format(clickHouseTimeLayout),
		}); err != nil {
			return fmt.Errorf("encode audit log %s: %w", log.ID, err)
		}
	}
	res, err := s.run(ctx, statement{
		query:    "INSERT INTO " + s.table + " FORMAT JSONEachRow",
		settings: s.insert,
		body:     &body,
	})
	if err != nil {
		return errutil.DatabaseErr("Failed to store audit logs").WithErrf("clickhouse InsertBatch(count=%d): %w", len(logs), err)
	}
	return res.Close()
}

// actorMetadata and eventMetadata are String columns, so they come back as JSON text.
type clickHouseRow struct {
	ID            string `json:"id"`
	Actor         string `json:"actor"`
	ActorMetadata string `json:"actorMetadata"`
	IPAddress     string `json:"ipAddress"`
	EventType     string `json:"eventType"`
	EventMetadata string `json:"eventMetadata"`
	UserAgent     string `json:"userAgent"`
	UserAgentType string `json:"userAgentType"`
	CreatedAt     string `json:"createdAt"`
	OrgID         string `json:"orgId"`
	ProjectID     string `json:"projectId"`
	ExpiresAt     string `json:"expiresAt"`
}

func (r *clickHouseRow) log() (*models.Log, error) {
	log := &models.Log{
		ID: r.ID, Actor: r.Actor, IPAddress: r.IPAddress, EventType: r.EventType, UserAgent: r.UserAgent,
		UserAgentType: r.UserAgentType, OrgID: r.OrgID, ProjectID: r.ProjectID,
		ActorMetadata: map[string]any{},
	}
	if r.ActorMetadata != "" {
		if err := json.Unmarshal([]byte(r.ActorMetadata), &log.ActorMetadata); err != nil {
			return nil, fmt.Errorf("actor metadata of audit log %s: %w", r.ID, err)
		}
	}
	if r.EventMetadata != "" {
		if err := json.Unmarshal([]byte(r.EventMetadata), &log.EventMetadata); err != nil {
			return nil, fmt.Errorf("event metadata of audit log %s: %w", r.ID, err)
		}
	}
	var err error
	if log.CreatedAt, err = time.ParseInLocation(clickHouseTimeLayout, r.CreatedAt, time.UTC); err != nil {
		return nil, fmt.Errorf("createdAt of audit log %s: %w", r.ID, err)
	}
	log.UpdatedAt = log.CreatedAt
	if r.ExpiresAt != "" {
		if log.ExpiresAt, err = time.ParseInLocation(clickHouseTimeLayout, r.ExpiresAt, time.UTC); err != nil {
			return nil, fmt.Errorf("expiresAt of audit log %s: %w", r.ID, err)
		}
	}
	return log, nil
}

const clickHouseColumns = `id, actor, actorMetadata, ipAddress, eventType, eventMetadata,
	userAgent, userAgentType, orgId, projectId, expiresAt, createdAt`

// Every read pins the session to UTC, so stored timestamps are printed and compared as UTC.
func (s *ClickHouse) selectLogs(ctx context.Context, st statement) ([]*models.Log, error) {
	if st.settings == nil {
		st.settings = map[string]string{}
	}
	st.settings["session_timezone"] = "UTC"
	st.settings["cancel_http_readonly_queries_on_client_close"] = "1"
	body, err := s.run(ctx, st)
	if err != nil {
		return nil, err
	}
	defer body.Close() //nolint:errcheck // the rows are already read or the read already failed
	logs := []*models.Log{}
	lines := bufio.NewReader(body)
	for {
		line, err := lines.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			var row clickHouseRow
			if err := json.Unmarshal(line, &row); err != nil {
				return nil, fmt.Errorf("decode clickhouse row: %w", err)
			}
			log, err := row.log()
			if err != nil {
				return nil, err
			}
			logs = append(logs, log)
		}
		if errors.Is(err, io.EOF) {
			return logs, nil
		}
		if err != nil {
			return nil, err
		}
	}
}

func (s *ClickHouse) Find(ctx context.Context, filter *models.Filter, page models.Page) ([]*models.Log, error) {
	where, params := s.matching(ctx, filter)
	params["limit"], params["offset"] = strconv.Itoa(page.Limit), strconv.Itoa(page.Offset)
	logs, err := s.selectLogs(ctx, statement{
		query: `SELECT ` + clickHouseColumns + ` FROM ` + s.table + ` WHERE ` + where + `
			ORDER BY createdAt DESC LIMIT {limit:UInt32} OFFSET {offset:UInt32} FORMAT JSONEachRow`,
		params: params,
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to read audit logs").WithErrf("clickhouse Find: %w", err)
	}
	return logs, nil
}

// FINAL drops rows a retried batch inserted twice, so an export never repeats a log.
func (s *ClickHouse) FindOlder(ctx context.Context, filter *models.Filter, after *models.Cursor, limit int) ([]*models.Log, error) {
	const timeoutMessage = "Failed to export audit logs due to timeout. Add more search filters."
	where, params := s.matching(ctx, filter)
	params["limit"] = strconv.Itoa(limit)
	if after != nil {
		where += ` AND createdAt <= {cursorCreatedAt:DateTime64(6, 'UTC')} AND (createdAt < {cursorCreatedAt:DateTime64(6, 'UTC')} OR id < {cursorId:UUID})`
		params["cursorCreatedAt"], params["cursorId"] = after.CreatedAt.UTC().Format(clickHouseTimeLayout), after.ID
	}
	settings := map[string]string{}
	if deadline, ok := ctx.Deadline(); ok {
		settings["max_execution_time"] = strconv.Itoa(max(1, int(math.Ceil(time.Until(deadline).Seconds()))))
	}
	logs, err := s.selectLogs(ctx, statement{
		query: `SELECT ` + clickHouseColumns + ` FROM ` + s.table + ` FINAL WHERE ` + where + `
			ORDER BY createdAt DESC, id DESC LIMIT {limit:UInt32} FORMAT JSONEachRow`,
		params: params, settings: settings,
	})
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || strings.Contains(strings.ToLower(err.Error()), "timeout") {
			return nil, errutil.GatewayTimeout("%s", timeoutMessage).WithErrf("clickhouse FindOlder: %w", err)
		}
		return nil, errutil.DatabaseErr("Failed to read audit logs").WithErrf("clickhouse FindOlder(orgId=%s): %w", filter.OrgID, err)
	}
	return logs, nil
}

// No ORDER BY: the count only needs to know whether matches run past the limit, and sorting the
// window keeps reading after it is already full.
func (s *ClickHouse) CountMatches(ctx context.Context, filter *models.Filter, limit int) (int, error) {
	where, params := s.matching(ctx, filter)
	params["matchCap"] = strconv.Itoa(limit)
	body, err := s.run(ctx, statement{
		query: `SELECT count() AS count FROM (SELECT 1 FROM ` + s.table + ` WHERE ` + where + `
			LIMIT {matchCap:UInt32}) FORMAT JSONEachRow`,
		params:   params,
		settings: map[string]string{"max_execution_time": "10", "cancel_http_readonly_queries_on_client_close": "1"},
	})
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count audit logs").WithErrf("clickhouse CountMatches: %w", err)
	}
	defer body.Close() //nolint:errcheck // the count is already read or the read already failed
	// count() is a UInt64, which ClickHouse quotes as a string in JSON output.
	var row struct {
		Count json.Number `json:"count"`
	}
	if err := json.NewDecoder(body).Decode(&row); err != nil {
		return 0, errutil.DatabaseErr("Failed to count audit logs").WithErrf("clickhouse CountMatches decode: %w", err)
	}
	count, err := strconv.Atoi(row.Count.String())
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count audit logs").WithErrf("clickhouse CountMatches count %q: %w", row.Count, err)
	}
	return count, nil
}

// matching builds the WHERE clause of a filter. orgId leads the primary key, and the dates are
// bound as DateTime64(6) so ClickHouse compares them with createdAt without a string conversion.
func (s *ClickHouse) matching(ctx context.Context, filter *models.Filter) (string, map[string]string) {
	params := map[string]string{
		"orgId":     filter.OrgID,
		"startDate": filter.StartDate.UTC().Format(clickHouseTimeLayout),
		"endDate":   filter.EndDate.UTC().Format(clickHouseTimeLayout),
	}
	where := []string{
		"orgId = {orgId:UUID}",
		"createdAt >= {startDate:DateTime64(6, 'UTC')}",
		"createdAt < {endDate:DateTime64(6, 'UTC')}",
	}
	equals := func(column, name, value string) {
		if value != "" {
			where = append(where, column+" = {"+name+":String}")
			params[name] = clickHouseString(value)
		}
	}
	equals("projectId", "projectId", filter.ProjectID)
	equals("userAgentType", "userAgentType", filter.UserAgentType)
	equals("actor", "actorType", filter.ActorType)
	if filter.ActorMetadataKey != "" {
		where = append(where, "JSONExtractString(actorMetadata, {actorMetaKey:String}) = {actorId:String}")
		params["actorMetaKey"], params["actorId"] = clickHouseString(filter.ActorMetadataKey), clickHouseString(filter.ActorMetadataValue)
	}
	if filter.EventTypes != nil {
		where = append(where, "eventType IN ({eventTypes:Array(String)})")
		params["eventTypes"] = clickHouseStringArray(filter.EventTypes)
	}
	if filter.ExcludedEventTypes != nil {
		where = append(where, "eventType NOT IN ({excludeEventTypes:Array(String)})")
		params["excludeEventTypes"] = clickHouseStringArray(filter.ExcludedEventTypes)
	}
	index := 0
	for _, key := range sortedKeys(filter.EventMetadata) {
		// Dropped rather than refused: the API accepts any metadata key.
		if !safeMetadataKey.MatchString(key) {
			s.logger.WarnContext(ctx, "Skipping unsafe eventMetadata filter key in ClickHouse query", slog.String("key", key))
			continue
		}
		keyParam, valueParam := "metaKey"+strconv.Itoa(index), "metaVal"+strconv.Itoa(index)
		where = append(where, "JSONExtractString(eventMetadata, {"+keyParam+":String}) = {"+valueParam+":String}")
		params[keyParam], params[valueParam] = clickHouseString(key), clickHouseString(filter.EventMetadata[key])
		index++
	}
	equals("JSONExtractString(eventMetadata, 'environment')", "envFilter", filter.Secret.Environment)
	equals("JSONExtractString(eventMetadata, 'secretPath')", "secretPathFilter", filter.Secret.SecretPath)
	// A single-secret event has secretKey at the top level; a multi-secret event lists its keys under `secrets`.
	if filter.Secret.SecretKey != "" {
		where = append(where, "(JSONExtractString(eventMetadata, 'secretKey') = {secretKeyFilter:String}"+
			" OR arrayExists(x -> JSONExtractString(x, 'secretKey') = {secretKeyFilter:String}, JSONExtractArrayRaw(eventMetadata, 'secrets')))")
		params["secretKeyFilter"] = clickHouseString(filter.Secret.SecretKey)
	}
	return strings.Join(where, " AND "), params
}

func sortedKeys(values map[string]string) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

var clickHouseEscapes = strings.NewReplacer(`\`, `\\`, "\t", `\t`, "\n", `\n`, "\r", `\r`)

// clickHouseString escapes a String parameter: the HTTP interface reads parameter values as
// tab-separated text.
func clickHouseString(value string) string {
	return clickHouseEscapes.Replace(value)
}

var clickHouseArrayEscapes = strings.NewReplacer(`\`, `\\`, `'`, `\'`, "\t", `\t`, "\n", `\n`, "\r", `\r`)

func clickHouseStringArray(values []string) string {
	quoted := make([]string, len(values))
	for i, value := range values {
		quoted[i] = "'" + clickHouseArrayEscapes.Replace(value) + "'"
	}
	return "[" + strings.Join(quoted, ",") + "]"
}
