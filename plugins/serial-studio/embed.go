// Package serialstudio embeds the static extension shipped with the application.
package serialstudio

import "embed"

// Only extension assets are distributed. The host supplies the SDK and license
// from the same sources as pack.py. Never include test books or build output.
//
//go:embed denova.plugin.json index.html studio.css locales/*.json src/*.mjs
var source embed.FS

// Files exposes read-only plugin assets at their original distribution paths.
func Files() embed.FS { return source }
