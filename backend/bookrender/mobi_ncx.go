package bookrender

import (
	"bytes"
	"unicode/utf8"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// An NCX offset may point at an opening tag rather than at its text. Put the
// marker in the existing text run (or beside its image), not inside an attribute
// or in a new empty paragraph that would renumber saved block locators.
func placeNCXAnchors(raw []byte, base int, encoding uint32, targets []int, emit func(at, fp int)) {
	if len(targets) == 0 {
		return
	}
	isUTF8 := encoding == 65001 || (encoding != 1252 && utf8.Valid(raw))
	z := html.NewTokenizer(bytes.NewReader(raw))
	lastContentEnd := -1
	literalStart := -1
	var skip atom.Atom
	placeAt := func(at, until int) {
		for len(targets) > 0 && targets[0] < base+until {
			emit(at, targets[0])
			targets = targets[1:]
		}
	}
	for start := 0; len(targets) > 0; {
		kind := z.Next()
		end := start + len(z.Raw())
		switch kind {
		case html.ErrorToken:
			// A target in trailing markup goes at the end of the last passage.
			if lastContentEnd >= 0 {
				placeAt(lastContentEnd, len(raw))
			}
			return
		case html.EndTagToken:
			if literalStart >= 0 {
				lastContentEnd = end
				literalStart = -1
			}
			if skip != 0 {
				name, _ := z.TagName()
				if atom.Lookup(name) == skip {
					skip = 0
				}
			}
		case html.StartTagToken, html.SelfClosingTagToken:
			name, _ := z.TagName()
			tag := atom.Lookup(name)
			if skip != 0 {
				break
			}
			switch tag {
			case atom.Plaintext, atom.Xmp, atom.Noembed, atom.Noframes:
				// The HTML parser treats markup inside these elements as text.
				literalStart = start
			case atom.Img:
				placeAt(start, end)
				lastContentEnd = end
			default:
				name := tag.String()
				if tag != atom.Head && kind == html.StartTagToken && droppedTags[name] && !voidHTMLTags[name] {
					skip = tag
				}
			}
		case html.TextToken:
			if skip == 0 && len(bytes.TrimSpace(z.Text())) > 0 {
				token := raw[start:end] // z.Text unescapes entities in the tokenizer's own buffer.
				lastContentEnd = end
				if literalStart >= 0 {
					placeAt(literalStart, end)
					lastContentEnd = literalStart
					break
				}
				amp, cursor := -1, 0
				for len(targets) > 0 && targets[0] < base+end {
					at := max(0, targets[0]-base-start)
					// Never split an HTML character reference or an encoded rune.
					for ; cursor < at; cursor++ {
						if token[cursor] == '&' {
							amp = cursor
						} else if !entityNameByte(token[cursor]) {
							amp = -1
						}
					}
					if amp >= 0 && (entityNameByte(token[at]) || token[at] == ';') {
						at = amp
					} else if at > 0 && token[at] == '\n' && token[at-1] == '\r' {
						at--
					} else if isUTF8 {
						floor := max(0, at-(utf8.UTFMax-1))
						for at > floor && !utf8.RuneStart(token[at]) {
							at--
						}
					}
					emit(start+at, targets[0])
					targets = targets[1:]
				}
			}
		}
		start = end
	}
}

func entityNameByte(c byte) bool {
	return c == '#' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}
