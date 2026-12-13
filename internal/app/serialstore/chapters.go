package serialstore

import "strings"

// Chapters mirrors Serial Studio's native-chapters.mjs. An edition number
// need not have the same meaning across source files. Use actual TOC anchors
// rather than guessing a chapter offset. Ambiguous or incomplete maps fail
// closed, while direct Line lookups remain available.
func (e *Evidence) Chapters() []EvidenceChapter {
	var volumes []EvidenceSection
	primary := false
	for _, s := range e.Sections {
		switch sectionRole(s.ID) {
		case 'V':
			volumes = append(volumes, s)
		case 'C':
			primary = true
		}
	}
	var chapters []EvidenceChapter
	if len(volumes) == 0 {
		for _, s := range e.Sections {
			role := sectionRole(s.ID)
			if role == 'F' || role == 'S' || (primary && role == 'E') {
				continue
			}
			title := strings.TrimSpace(s.Title)
			if title == "" {
				title = s.ID
			}
			chapters = append(chapters, EvidenceChapter{SourceID: s.ID, Title: title, Volume: strings.TrimSpace(s.Arc)})
		}
		return chapters
	}
	links := make(map[int]EvidenceChapter)
	used := make(map[string]bool)
	for _, c := range e.Cards {
		if c.Kind != "contents" {
			continue
		}
		var ch EvidenceChapter
		anchor := 0
		seen := map[string]bool{}
		for _, r := range c.Refs {
			switch sectionRole(r.Section) {
			case 'V':
				if anchor != 0 {
					return nil
				}
				anchor = r.Line
			case 'C', 'E':
				if seen[r.Section] {
					continue
				}
				seen[r.Section] = true
				if ch.SourceID == "" {
					ch.SourceID = r.Section
				} else {
					ch.Alternatives = append(ch.Alternatives, r.Section)
				}
			}
		}
		if anchor == 0 || ch.SourceID == "" || links[anchor].SourceID != "" || used[ch.SourceID] {
			return nil
		}
		links[anchor] = ch
		used[ch.SourceID] = true
	}
	for _, v := range volumes {
		text := v.Text
		for n := v.Start; text != ""; n++ {
			first, rest := splitLine(text)
			text = rest
			title := strings.TrimSpace(first)
			if title == "" {
				continue
			}
			ch, ok := links[n]
			if !ok {
				return nil
			}
			ch.Title, ch.Volume = title, strings.TrimSpace(v.Title)
			chapters = append(chapters, ch)
		}
	}
	if len(chapters) != len(links) {
		return nil
	}
	return chapters
}

// Only reserved numeric IDs have edition-specific behavior.
func sectionRole(id string) byte {
	if len(id) < 2 {
		return 0
	}
	for i := 1; i < len(id); i++ {
		if id[i] < '0' || id[i] > '9' {
			return 0
		}
	}
	return id[0]
}
