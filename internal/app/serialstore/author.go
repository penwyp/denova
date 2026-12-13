package serialstore

import (
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"reflect"
	"regexp"
	"strings"
	"time"
)

var editionID = regexp.MustCompile("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")

// authorDocs verifies the same private documents as snapshot.mjs before
// staging anything. The only variable part of a filename is a checked UUID.
// Keep each original JSON string byte-for-byte, including its whitespace.
func authorDocs(studio json.RawMessage, fallbackPlan string) (map[string][]byte, error) {
	docs := make(map[string][]byte)
	if len(studio) == 0 || bytes.Equal(bytes.TrimSpace(studio), []byte("null")) {
		quoted, err := jsontext.AppendQuote(nil, fallbackPlan)
		if err != nil {
			return nil, ErrInvalid
		}
		seed := `{"version":1,"value":{"text":` + string(quoted) + `}}`
		if !authorSizeOK("author-plan.json", seed) {
			return nil, ErrInvalid
		}
		docs["author-plan.json"] = []byte(seed)
		return docs, nil
	}
	var data map[string]any
	if jsonv2.Unmarshal(studio, &data) != nil || len(data) != 7 ||
		data["format"] != "serial-studio/author" || data["version"] != 1.0 {
		return nil, ErrInvalid
	}
	// JSON v2 uses the minimal escaping of JSON.stringify for string arrays,
	// including literal angle brackets, ampersands and Unicode line separators.
	anchors := [3]any{data["working"], data["plan"], data["index"]}
	encoded, err := jsonv2.Marshal(anchors)
	if err != nil || digest(encoded) != data["digest"] {
		return nil, ErrInvalid
	}
	var values [3]map[string]any
	for i, key := range []string{"working", "plan", "index"} {
		raw, exists := data[key]
		if !exists {
			return nil, ErrInvalid
		}
		if raw == nil {
			continue
		}
		path := [...]string{"working.json", "author-plan.json", "serial-index.json"}[i]
		text, ok := raw.(string)
		if !ok || !authorSizeOK(path, text) || jsonv2.Unmarshal([]byte(text), &values[i]) != nil || values[i] == nil {
			return nil, ErrInvalid
		}
		docs[path] = []byte(text)
	}
	var entries []any
	if index := values[2]; index != nil {
		var ok bool
		entries, ok = index["entries"].([]any)
		if !ok || index["format"] != 1.0 {
			return nil, ErrInvalid
		}
	}
	editions, ok := data["editions"].([]any)
	if !ok || len(editions) != len(entries) {
		return nil, ErrInvalid
	}
	branches := make(map[string]string, len(entries))
	for i, raw := range entries {
		entry, _ := raw.(map[string]any)
		if !validIndexEntry(entry, branches) {
			return nil, ErrInvalid
		}
		id := entry["id"].(string)
		path := "edition-" + id + ".json"
		text, ok := editions[i].(string)
		if !ok || !authorSizeOK(path, text) || !matchesEdition(entry, text) {
			return nil, ErrInvalid
		}
		docs[path] = []byte(text)
		branches[id] = entry["branch"].(string)
	}
	if working := values[0]; working != nil {
		value, _ := working["value"].(map[string]any)
		if working["version"] != 1.0 || !validDraft(value, branches) {
			return nil, ErrInvalid
		}
	}
	if planDoc := values[1]; planDoc != nil {
		value, _ := planDoc["value"].(map[string]any)
		if planDoc["version"] != 1.0 || !hasAuthorStrings(value, "text") {
			return nil, ErrInvalid
		}
	}
	return docs, nil
}

// Match both the host's document cap and the escaped PUT envelope.
func authorSizeOK(path, text string) bool {
	if len(text) > docLimit {
		return false
	}
	encoded, err := jsonv2.Marshal(map[string]any{"path": path, "content": text, "expectedRevision": nil})
	return err == nil && len(encoded) <= 2*docLimit
}

func validAuthorTime(value any) bool {
	stamp, _ := value.(string)
	if len(stamp) < 16 || stamp[10] != 'T' {
		return false
	}
	if _, err := time.Parse(time.RFC3339Nano, stamp); err == nil {
		return true
	}
	// JS also accepts ISO timestamps from local-time exports.
	for _, layout := range []string{"2006-01-02T15:04:05", "2006-01-02T15:04", "2006-01-02T15:04Z07:00"} {
		if _, err := time.Parse(layout, stamp); err == nil {
			return true
		}
	}
	return false
}

func validIndexEntry(entry map[string]any, branches map[string]string) bool {
	sum, _ := entry["sha256"].(string)
	checksum, _ := entry["digest"].(string)
	if !hashPattern.MatchString(sum) || !hashPattern.MatchString(checksum) {
		return false
	}
	id, _ := entry["id"].(string)
	if !editionID.MatchString(id) || branches[id] != "" || !validAuthorTime(entry["createdAt"]) {
		return false
	}
	for _, key := range []string{"chapter", "title", "branch"} {
		s, _ := entry[key].(string)
		if strings.TrimSpace(s) == "" {
			return false
		}
	}
	parent, hasParent := entry["parentId"]
	published, hasPublished := entry["publishedAt"]
	if !hasParent || !hasPublished || published != nil && (entry["branch"] != "main" || !validAuthorTime(published)) {
		return false
	}
	if parent == nil {
		return true
	}
	p, _ := parent.(string)
	return branches[p] == "main" || branches[p] == entry["branch"]
}

func matchesEdition(entry map[string]any, text string) bool {
	var doc map[string]any
	if digest([]byte(text)) != entry["digest"] || jsonv2.Unmarshal([]byte(text), &doc) != nil || doc["format"] != 1.0 {
		return false
	}
	edition, _ := doc["edition"].(map[string]any)
	body, _ := edition["body"].(string)
	if strings.TrimSpace(body) == "" || digest([]byte(body)) != entry["sha256"] || !hasAuthorStrings(edition, "note") {
		return false
	}
	for _, key := range []string{"id", "chapter", "title", "branch", "parentId", "createdAt"} {
		if actual, ok := edition[key]; !ok || actual != entry[key] {
			return false
		}
	}
	raw, exists := edition["facts"]
	if !exists {
		return true
	}
	facts, ok := raw.([]any)
	if !ok {
		return false
	}
	for _, item := range facts {
		fact, _ := item.(map[string]any)
		for _, key := range []string{"text", "kind", "quote"} {
			s, _ := fact[key].(string)
			if strings.TrimSpace(s) == "" {
				return false
			}
		}
		if _, exists := fact["who"]; exists && !hasAuthorStrings(fact, "who") {
			return false
		}
		quote := fact["quote"].(string)
		if first := strings.Index(body, quote); first == -1 || first != strings.LastIndex(body, quote) {
			return false
		}
	}
	return true
}

func hasAuthorStrings(obj map[string]any, keys ...string) bool {
	for _, key := range keys {
		if _, ok := obj[key].(string); !ok {
			return false
		}
	}
	return true
}

func validDraftMode(value any) bool {
	return value == "continue" || value == "rewrite" || value == "beats" || value == "review"
}

func validDraftCandidate(c map[string]any) bool {
	for _, key := range []string{"stale", "partial"} {
		if v, exists := c[key]; exists {
			if _, ok := v.(bool); !ok {
				return false
			}
		}
	}
	return validDraftMode(c["mode"])
}

// An unfinished draft can contain incomplete evidence. Only a confirmed
// edition must bind every quote to one unique passage in its body.
func validDraft(d map[string]any, branches map[string]string) bool {
	id, _ := d["chapterId"].(string)
	values, _ := d["values"].(map[string]any)
	_, manual := d["manual"].(bool)
	if strings.TrimSpace(id) == "" || !manual || !validDraftMode(values["mode"]) ||
		!hasAuthorStrings(values, "title", "body", "tail", "goal", "rules", "stop", "pov", "words", "result") {
		return false
	}
	raw, exists := d["candidate"]
	candidate, _ := raw.(map[string]any)
	variants, ok := d["variants"].([]any)
	if !exists || raw != nil && !validDraftCandidate(candidate) || !ok || len(variants) > 5 {
		return false
	}
	for _, v := range variants {
		variant, _ := v.(map[string]any)
		if !validDraftCandidate(variant) || !hasAuthorStrings(variant, "text") {
			return false
		}
	}
	link, _ := d["link"].(map[string]any)
	parent, exists := link["parentId"]
	parentID, _ := parent.(string)
	facts, ok := link["facts"].([]any)
	if !ok || !exists || parent != nil && branches[parentID] == "" || !hasAuthorStrings(link, "branch", "note") {
		return false
	}
	for _, item := range facts {
		fact, _ := item.(map[string]any)
		kind := fact["kind"]
		if kind != "fact" && kind != "claim" && kind != "promise" && kind != "secret" ||
			!hasAuthorStrings(fact, "text", "quote", "who") {
			return false
		}
	}
	return true
}

// mergeIndexes retains local publication decisions and appends only new
// editions, in parent-before-child order. The caller saves edition documents
// before publishing this index and backs up the previous index on change.
func mergeIndexes(local, incoming []byte) ([]byte, error) {
	var current map[string]any
	var combined []any
	seen := make(map[string]map[string]any)
	added := false
	for pass, data := range [][]byte{local, incoming} {
		var index map[string]any
		if len(data) > docLimit || jsonv2.Unmarshal(data, &index) != nil || index["format"] != 1.0 {
			return nil, ErrConflict
		}
		entries, ok := index["entries"].([]any)
		if !ok {
			return nil, ErrConflict
		}
		if pass == 0 {
			current = index
		}
		branches := make(map[string]string, len(entries))
		for _, raw := range entries {
			entry, _ := raw.(map[string]any)
			if !validIndexEntry(entry, branches) {
				return nil, ErrConflict
			}
			id := entry["id"].(string)
			branches[id] = entry["branch"].(string)
			if old, exists := seen[id]; exists {
				entry["publishedAt"] = old["publishedAt"]
				if !reflect.DeepEqual(old, entry) {
					return nil, ErrConflict
				}
				continue
			}
			seen[id] = entry
			combined = append(combined, entry)
			added = pass == 1
		}
	}
	if !added {
		return local, nil
	}
	current["entries"] = combined
	data, err := jsonv2.Marshal(current, jsonv2.Deterministic(true))
	if err != nil || !authorSizeOK("serial-index.json", string(data)) {
		return nil, ErrConflict
	}
	return data, nil
}
