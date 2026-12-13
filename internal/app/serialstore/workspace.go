// Package serialstore writes the Serial Studio v1 interchange format using the
// same content-addressed documents and revisions as the browser plugin.
package serialstore

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	oldjson "encoding/json"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"regexp"
	"strings"
)

const (
	workspaceLimit = 64 << 20
	docLimit       = 512 << 10
)

var (
	ErrInvalid       = errors.New("invalid Serial Studio workspace")
	ErrConflict      = errors.New("incompatible local Serial Studio state")
	ErrDifferentBook = errors.New("different Serial Studio source")
	idPattern        = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	hashPattern      = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// These keys would shadow members of Object.prototype in the consumer.
func validID(id string) bool {
	switch id {
	case "__proto__", "constructor", "__defineGetter__", "__defineSetter__", "hasOwnProperty",
		"__lookupGetter__", "__lookupSetter__", "isPrototypeOf", "propertyIsEnumerable",
		"toString", "valueOf", "toLocaleString":
		return false
	}
	return idPattern.MatchString(id)
}

type fields map[string]jsontext.Value

// Reject malformed, highly amplified arrays while decoding. A 64 MiB archive
// can contain millions of nulls even though it cannot fit that many cards.
type rows[T any] []T

func (r *rows[T]) UnmarshalJSONFrom(d *jsontext.Decoder) error {
	if tok, err := d.ReadToken(); err != nil || tok.Kind() != '[' {
		return ErrInvalid
	}
	*r = rows[T]{}
	for d.PeekKind() != ']' {
		var item T
		if len(*r) >= 1<<20 || d.PeekKind() == 'n' || json.UnmarshalDecode(d, &item) != nil {
			return ErrInvalid
		}
		*r = append(*r, item)
	}
	_, err := d.ReadToken()
	return err
}

type workspace struct {
	Format     string             `json:"format"`
	Version    int                `json:"version"`
	SourceHash string             `json:"sourceHash"`
	Title      string             `json:"title"`
	Author     *string            `json:"author"`
	Plan       *string            `json:"plan"`
	Studio     oldjson.RawMessage `json:"studio"`
	Sections   rows[struct {
		ID    string  `json:"id"`
		Title *string `json:"title"`
		Arc   *string `json:"arc"`
		Start int     `json:"start"`
		Text  string  `json:"text"`
	}] `json:"sections"`
	Cards rows[jsontext.Value] `json:"cards"`
	byID  fields
}

type card struct {
	ID    string            `json:"id"`
	Kind  string            `json:"kind"`
	Title string            `json:"title"`
	Body  *string           `json:"body"`
	Tags  rows[string]      `json:"tags"`
	Refs  rows[EvidenceRef] `json:"refs"`
}

func lineCount(text string) int {
	n := strings.Count(text, "\r") + strings.Count(text, "\n") - strings.Count(text, "\r\n")
	if !strings.HasSuffix(text, "\n") && !strings.HasSuffix(text, "\r") {
		n++
	}
	return n
}

func decodeBook(ctx context.Context, data []byte, collect func(card)) (*workspace, error) {
	var w workspace
	if json.Unmarshal(data, &w) != nil || w.Format != "serial-studio/workspace" || w.Version != 1 ||
		strings.TrimSpace(w.Title) == "" || w.Author == nil || w.Plan == nil || len(w.Sections) == 0 || w.Cards == nil {
		return nil, ErrInvalid
	}
	type span struct{ start, end int }
	spans := make(map[string]span, len(w.Sections))
	next := 1
	hash := sha256.New()
	for i, section := range w.Sections {
		text := section.Text
		if !validID(section.ID) || spans[section.ID].start != 0 || section.Title == nil || section.Arc == nil ||
			text == "" || section.Start != next {
			return nil, ErrInvalid
		}
		hash.Write([]byte(text))
		if i != len(w.Sections)-1 && !strings.HasSuffix(text, "\n") && !strings.HasSuffix(text, "\r") {
			return nil, ErrInvalid
		}
		next += lineCount(text)
		spans[section.ID] = span{section.Start, next}
	}
	if hex.EncodeToString(hash.Sum(nil)) != w.SourceHash {
		return nil, ErrInvalid
	}
	w.byID = make(fields, len(w.Cards))
	for _, raw := range w.Cards {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var c card
		if json.Unmarshal(raw, &c) != nil || !validID(c.ID) || w.byID[c.ID] != nil || strings.TrimSpace(c.Kind) == "" ||
			strings.TrimSpace(c.Title) == "" || c.Body == nil || c.Tags == nil || c.Refs == nil {
			return nil, ErrInvalid
		}
		for _, ref := range c.Refs {
			s, ok := spans[ref.Section]
			if !ok || ref.Line < s.start || ref.Line >= s.end {
				return nil, ErrInvalid
			}
		}
		w.byID[c.ID] = raw
		if collect != nil {
			collect(c)
		}
	}
	return &w, nil
}

func (w *workspace) decisions(data []byte) (fields, error) {
	var reviews fields
	if json.Unmarshal(data, &reviews) != nil || reviews == nil {
		return nil, ErrInvalid
	}
	for id, raw := range reviews {
		var value struct {
			State string         `json:"state"`
			Note  *string        `json:"note"`
			Body  jsontext.Value `json:"body"`
		}
		if w.byID[id] == nil || json.Unmarshal(raw, &value) != nil || value.Note == nil ||
			(value.Body != nil && value.Body.Kind() != '"') {
			return nil, ErrInvalid
		}
		switch value.State {
		case "approved", "pending", "rejected":
		default:
			return nil, ErrInvalid
		}
	}
	return reviews, nil
}

// Split the frequently edited review overlay from the original book. Raw
// nested values preserve future fields and the card key order used by the
// browser's review-catalog and native snapshot checksums.
func splitWorkspace(data []byte) ([]byte, fields, *workspace, error) {
	var book fields
	if len(data) > workspaceLimit || json.Unmarshal(data, &book) != nil {
		return nil, nil, nil, ErrInvalid
	}
	// Reject case variants that legacy JSON decoders might treat as aliases.
	for key := range book {
		for _, field := range []string{"format", "version", "sourceHash", "title", "author", "sections", "cards", "reviews", "studio", "nativeCopy"} {
			if key != field && strings.EqualFold(key, field) {
				return nil, nil, nil, ErrInvalid
			}
		}
	}
	rawReviews := book["reviews"]
	delete(book, "reviews")
	encoded, err := json.Marshal(book, json.Deterministic(true))
	if err != nil {
		return nil, nil, nil, ErrInvalid
	}
	w, err := decodeBook(context.Background(), encoded, nil)
	if err != nil {
		return nil, nil, nil, err
	}
	reviews, err := w.decisions(rawReviews)
	return encoded, reviews, w, err
}

func sameReview(a, b jsontext.Value) bool {
	if bytes.Equal(a, b) {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	left, right := a.Clone(), b.Clone()
	return left.Canonicalize() == nil && right.Canonicalize() == nil && bytes.Equal(left, right)
}
