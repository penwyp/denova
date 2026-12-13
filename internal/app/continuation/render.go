package continuation

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"denova/internal/app/bookpackage"
	"denova/internal/app/serialstore"
	"denova/internal/revisionfile"
)

type card = serialstore.EvidenceCard
type language bool

func (zh language) pick(cn, en string) string {
	if zh {
		return cn
	}
	return en
}

func clip(text string, max int) string {
	if len(text) <= max {
		return text
	}
	for max > 0 && !utf8.RuneStart(text[max]) {
		max--
	}
	return text[:max] + "…"
}

func inline(s string) string { return strings.Join(strings.Fields(s), " ") }
func (zh language) label(c card) string {
	if c.State == "approved" {
		return zh.pick("已审", "reviewed")
	}
	return zh.pick("待核", "unverified")
}

func cite(c card) string {
	var refs []string
	for i, r := range c.Refs {
		if i >= 3 && i < len(c.Refs)-1 {
			continue
		}
		refs = append(refs, fmt.Sprintf("%s:L%d", r.Section, r.Line))
	}
	return strings.Join(refs, " · ")
}

// Use exact native bytes to associate current chapters with imported evidence.
// A renamed file can still match. An edited passage is never assigned a source
// by position or by extrapolating another edition's chapter numbers.
type match struct {
	ids    []string
	origin string
	last   bool
}

func align(recent []scene, e *serialstore.Evidence) []match {
	out := make([]match, len(recent))
	lookup := map[string][]int{}
	for i, f := range recent {
		lookup[f.revision] = append(lookup[f.revision], i)
	}
	sections := map[string]serialstore.EvidenceSection{}
	for _, s := range e.Sections {
		sections[s.ID] = s
	}
	order := e.Chapters()
	for i, c := range order {
		s, ok := sections[c.SourceID]
		if !ok {
			continue
		}
		key := revisionfile.Revision([]byte(bookpackage.SourceMarkdown(s.Text, s.Title, c.Title)))
		for _, idx := range lookup[key] {
			m := &out[idx]
			if m.origin != "" {
				*m = match{origin: "?"}
				continue
			}
			m.ids = append([]string{c.SourceID}, c.Alternatives...)
			m.last = i == len(order)-1
			m.origin = fmt.Sprintf("%s:L%d–L%d", s.ID, s.Start, s.End)
			// Cite the last matching narrative line, not a footer or blank line.
			lines := strings.Split(strings.ReplaceAll(strings.ReplaceAll(s.Text, "\r\n", "\n"), "\r", "\n"), "\n")
			for j := len(lines) - 1; j >= 0; j-- {
				if v := strings.TrimSpace(lines[j]); v != "" && strings.HasSuffix(recent[idx].tail, v) {
					m.origin += fmt.Sprintf(" · %s:L%d", s.ID, s.Start+j)
					break
				}
			}
			for _, id := range c.Alternatives {
				if alt, ok := sections[id]; ok {
					m.origin += fmt.Sprintf(" ↔ %s:L%d–L%d", alt.ID, alt.Start, alt.End)
				}
			}
		}
	}
	return out
}

type materials struct {
	language
	byKind  map[string][]card
	recent  map[string]int
	links   []match
	rulings map[string]bool
}

var ruled = regexp.MustCompile("(?m)^- \\[[xX]\\] ([a-zA-Z0-9_-]+)[ \\t]+([^\\s].*)$")

func (s *snapshot) selectMaterials(e *serialstore.Evidence, zh language) materials {
	m := materials{language: zh, byKind: map[string][]card{}, recent: map[string]int{}, links: align(s.recent, e), rulings: map[string]bool{}}
	for i, link := range m.links {
		for _, id := range link.ids {
			m.recent[id] = i
		}
	}
	answers := map[string]string{}
	for _, line := range ruled.FindAllStringSubmatch(s.docs[decisions].text, -1) {
		answers[line[1]] = inline(line[2])
	}
	s.Cards = len(e.Cards)
	s.Decisions, s.Proposals = 0, 0
	for _, c := range e.Cards {
		if c.State == "rejected" {
			continue
		}
		m.byKind[c.Kind] = append(m.byKind[c.Kind], c)
		if c.Kind == "parallel" || c.Kind == "conflict" {
			// A checkbox alone cannot decide between two variants.
			if a := answers[c.ID]; a != "" && a != clip(inline(c.Title), 200) {
				m.rulings[c.ID] = true
			} else {
				s.Decisions++
			}
		}
		if c.Kind == "task" {
			s.Proposals++
		}
	}
	return m
}

func (m materials) relevant(c card) bool {
	for _, r := range c.Refs {
		if _, ok := m.recent[r.Section]; ok {
			return true
		}
	}
	return false
}

// Limit each topic independently so a long inventory cannot crowd out the
// ending, source conflicts, or human decisions. The full index stays queryable.
func (m materials) rows(b *strings.Builder, kinds string, count, size int, recentOnly bool) {
	used := 0
	for _, kind := range strings.Fields(kinds) {
		for _, c := range m.byKind[kind] {
			if m.rulings[c.ID] || recentOnly && !m.relevant(c) {
				continue
			}
			if used == count {
				b.WriteString(m.pick("\n其余条目按卡片编号或关键词核对。\n", "\nLook up the remaining cards by ID or keyword.\n"))
				return
			}
			fmt.Fprintf(b, "\n- **%s** · %s · %s　%s  \n  %s\n", clip(inline(c.Title), 160), m.label(c), c.ID, clip(inline(c.Body), size), cite(c))
			used++
		}
	}
}

func (s *snapshot) render(e *serialstore.Evidence, zh language) map[string]string {
	m := s.selectMaterials(e, zh)
	docs := map[string]string{}
	var b strings.Builder
	fmt.Fprintf(&b, "# %s · %s\n\n%s\n\n", zh.pick("长期方向", "Long-term direction"), inline(e.Title), zh.pick("作者规划不能作为事件已经发生的依据。遮挡、裁切和空缺保持未知。", "Plans are not events. Leave redactions, cropping and missing details unknown."))
	if strings.TrimSpace(e.Plan) != "" {
		b.WriteString(clip(e.Plan, 64<<10))
	} else {
		b.WriteString(zh.pick("未提供长期规划。先与作者确认方向。", "No long-term plan supplied. Confirm the direction with the author."))
	}
	if len(m.byKind["plan"]) > 0 {
		b.WriteString(zh.pick("\n\n## 规划对照索引（以原文核实进度）\n", "\n\n## Plan index (verify progress in the manuscript)\n"))
		for i, c := range m.byKind["plan"] {
			if i == 60 {
				break
			}
			fmt.Fprintf(&b, "\n- %s · %s\n", c.ID, clip(inline(c.Title), 180))
		}
	}
	docs[outline] = b.String() + "\n"
	b.Reset()
	fmt.Fprintf(&b, "# %s\n\n%s\n\n%s\n\n> %s\n", zh.pick("当前进度", "Current progress"), s.Path, zh.pick("最近的正文末段（阅读节选，已略去可识别的尾注和推广文字）", "Latest manuscript ending (excerpt, known promotional text and end notes omitted)"), strings.ReplaceAll(s.recent[0].tail, "\n", "\n> "))
	b.WriteString(zh.pick("\n## 近期正文与来源（由近及远）\n", "\n## Recent prose and sources, newest first\n"))
	for i, sc := range s.recent {
		link := m.links[i]
		origin := link.origin
		if len(link.ids) == 0 {
			origin = zh.pick("本地新增、改写或无法唯一匹配，以正文为准", "Local, revised or ambiguous. Use the manuscript.")
		}
		fmt.Fprintf(&b, "\n- %s · %s\n", sc.Path, clip(origin, 360))
		found := false
		for _, kind := range []string{"contents", "chapter"} {
			if found {
				break
			}
			for _, c := range m.byKind[kind] {
				for _, r := range c.Refs {
					if k, ok := m.recent[r.Section]; ok && i == k {
						fmt.Fprintf(&b, "  %s · %s　%s\n", m.label(c), c.ID, clip(inline(strings.SplitN(c.Body, "\n", 2)[0]), 700))
						found = true
						break
					}
				}
				if found {
					break
				}
			}
		}
	}
	docs[progress] = b.String()
	b.Reset()
	fmt.Fprintf(&b, "# %s\n\n%s\n\n%s\n", zh.pick("人物现状与知情范围", "Character continuity and knowledge"), s.Path, zh.pick("以下是导入时的核对线索。人物说法、亲见、推断和已知事实须分开。位置、伤势、物品、承诺和消息到达时间以最新正文为准。", "Imported leads only. Distinguish testimony, observation and inference. Check location, injuries, assets, promises and information flow against the latest prose."))
	if !m.links[0].last {
		b.WriteString(zh.pick("\n**当前断点与导入末章不一致。以下为历史线索，不能替代新章。**\n", "\n**The live ending differs from the import. These are historical leads only.**\n"))
	}
	m.rows(&b, "handoff", 28, 740, false)
	b.WriteString(zh.pick("\n## 近期人物记录\n", "\n## Recent character references\n"))
	seen := map[string]bool{}
	for i := range s.recent {
		for _, kind := range []string{"people", "character", "advance"} {
			for _, c := range m.byKind[kind] {
				if len(seen) >= 32 || seen[c.Title] {
					continue
				}
				for _, r := range c.Refs {
					if rank, ok := m.recent[r.Section]; ok && rank == i {
						fmt.Fprintf(&b, "\n- %s · %s · %s　%s　%s:L%d\n", clip(inline(c.Title), 120), m.label(c), c.ID, clip(inline(c.Body), 360), r.Section, r.Line)
						seen[c.Title] = true
						break
					}
				}
			}
		}
	}
	if len(seen) == 0 {
		b.WriteString(zh.pick("\n近期没有可唯一定位的人物卡。请从当前正文补核。\n", "\nNo matching recent character cards. Check the live chapters.\n"))
	}
	docs[characters] = b.String()
	b.Reset()

	fmt.Fprintf(&b, "# %s\n\n%s\n\n%s\n", zh.pick("作者裁定", "Author rulings"), zh.pick("只把作者明确决定的内容写在这里。保留卡片编号，把对应行改成「- [x] 编号 选择及适用范围」。只勾选而没改写的问题仍待裁定。", "Record explicit author decisions here. Replace an open question with “- [x] ID decision and scope”. Checking an unchanged question does not decide it."), zh.pick("新增裁定可另起一行。以作者最后明确的决定为准。", "Add separate lines for other rulings. The latest explicit decision governs."))
	for _, kind := range []string{"parallel", "conflict"} {
		for i, c := range m.byKind[kind] {
			if i >= 100 {
				break
			}
			fmt.Fprintf(&b, "\n- [ ] %s %s\n", c.ID, clip(inline(c.Title), 200))
		}
	}
	docs[decisions] = b.String()
	b.Reset()

	fmt.Fprintf(&b, "# %s\n\n%s\n\n%s\n", zh.pick("续写交接", "Continuation handoff"), s.Path, zh.pick("先看 setting/continuation-decisions.md、进度、人物现状和长期大纲。校对时按来源编号与绝对行号配对，↔ 两边是不同版本。被选入当前书稿不等于作者已消除异文。", "Read author rulings, progress, character states and outline. Pair each source ID with its absolute line. ↔ separates editions. Displaying one edition does not settle a dispute."))
	if !m.links[0].last {
		b.WriteString(zh.pick("\n导入时的断点已经变化或无法唯一对齐。旧任务不可直接沿用。\n", "\nThe imported ending changed or is not uniquely aligned. Recheck prior tasks.\n"))
	}
	fmt.Fprintf(&b, "\n## %s\n", zh.pick("版本差异与待核条件", "Edition differences and open conditions"))
	m.rows(&b, "parallel", 12, 620, false)
	m.rows(&b, "conflict correction", 8, 420, true)
	fmt.Fprintf(&b, "\n## %s\n", zh.pick("待追线索，尚非结论", "Open threads, not conclusions"))
	m.rows(&b, "thread", 24, 440, false)
	m.rows(&b, "chain hooks", 8, 320, true)
	fmt.Fprintf(&b, "\n## %s\n", zh.pick("能力与持有物，须核对消耗和归属", "Abilities and possessions, verify costs and ownership"))
	m.rows(&b, "powers item progression", 12, 330, true)
	fmt.Fprintf(&b, "\n## %s\n", zh.pick("规划与审读提示，均非已发生事实", "Plan and editing notes, not events"))
	m.rows(&b, "plan editorial", 6, 530, true)
	docs[guide] = b.String()
	b.Reset()

	// Do not insert a competing chapter group beside an author's existing plan.
	if s.Proposals > 0 && m.links[0].last && len(s.plans) == 0 {
		fmt.Fprintf(&b, "# %s\n\n%s\n\n%s\n", zh.pick("待审分场提案", "Unapproved scene proposals"), s.Path, zh.pick("这些卡片可在同一章内使用，条数不等于章数。仅供作者选择。正文改变或尚未确认时，不能据此自动续写。", "Several cards may belong to one chapter. Never treat card count as chapter count. Require author selection and a matching live ending before writing prose."))
		m.rows(&b, "task", 16, 860, false)
		docs[group] = b.String()
	}
	return docs
}
