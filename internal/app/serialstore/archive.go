package serialstore

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json/v2"
	"io"
)

const blockSize = 360 << 10

type ref struct {
	Size   int      `json:"size"`
	Digest string   `json:"digest"`
	Inline string   `json:"inline,omitzero"`
	Blocks []string `json:"blocks,omitzero"`
}

type snapshot struct {
	Book    ref `json:"book"`
	Reviews ref `json:"reviews"`
}

type head struct {
	Version  int       `json:"version"`
	Current  snapshot  `json:"current"`
	Previous *snapshot `json:"previous"`
}

func (r ref) valid() bool {
	if r.Size <= 0 || r.Size > workspaceLimit || !hashPattern.MatchString(r.Digest) {
		return false
	}
	if r.Inline != "" {
		return r.Blocks == nil
	}
	if len(r.Blocks) == 0 || len(r.Blocks) > (workspaceLimit+blockSize-1)/blockSize+1 {
		return false
	}
	for _, id := range r.Blocks {
		if !hashPattern.MatchString(id) {
			return false
		}
	}
	return true
}

func (s snapshot) valid() bool {
	return s.Book.valid() && s.Reviews.valid() && s.Book.Size+s.Reviews.Size <= workspaceLimit
}

func blockPath(id string) string { return "workspace-block-" + id + ".json" }

// Both digests are part of the plugin's v1 wire format. The compressed blocks
// hash a quoted Base64 JSON string, the document hashes the raw UTF-8 JSON.
func pack(data []byte, inline bool, blocks map[string][]byte) (ref, error) {
	var compressed bytes.Buffer
	writer, err := gzip.NewWriterLevel(&compressed, gzip.BestSpeed)
	if err != nil {
		return ref{}, err
	}
	if _, err := writer.Write(data); err != nil {
		return ref{}, err
	}
	if err := writer.Close(); err != nil {
		return ref{}, err
	}
	r := ref{Size: len(data), Digest: digest(data)}
	if inline && compressed.Len() <= 96<<10 {
		r.Inline = base64.StdEncoding.EncodeToString(compressed.Bytes())
	} else {
		for compressed.Len() > 0 {
			content, err := json.Marshal(compressed.Next(blockSize))
			if err != nil {
				return ref{}, err
			}
			id := digest(content)
			r.Blocks = append(r.Blocks, id)
			blocks[blockPath(id)] = content
		}
	}
	if !r.valid() {
		return ref{}, ErrInvalid
	}
	return r, nil
}

// Validate the head before constructing any block paths, and bound both the
// compressed and decompressed streams before trusting data from disk.
func restore(ctx context.Context, root string, r ref) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !r.valid() {
		return nil, ErrConflict
	}
	var compressed bytes.Buffer
	if r.Inline != "" {
		raw, err := base64.StdEncoding.DecodeString(r.Inline)
		if err != nil {
			return nil, ErrConflict
		}
		compressed.Write(raw)
	}
	for _, id := range r.Blocks {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		file, err := read(root, blockPath(id))
		if err != nil {
			return nil, err
		}
		var chunk []byte
		if !file.Exists || digest(file.Content) != id || json.Unmarshal(file.Content, &chunk) != nil ||
			len(chunk) == 0 || len(chunk) > blockSize {
			return nil, ErrConflict
		}
		compressed.Write(chunk)
	}
	reader, err := gzip.NewReader(&compressed)
	if err != nil {
		return nil, ErrConflict
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, int64(r.Size)+1))
	if err != nil || len(data) != r.Size || digest(data) != r.Digest {
		return nil, ErrConflict
	}
	return data, nil
}
