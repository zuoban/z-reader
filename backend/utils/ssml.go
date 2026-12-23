package utils

import (
	"encoding/xml"
	"io"
	"slices"
	"strings"
)

var speechAttributes = map[string][]string{
	"speak":               {"version", "xmlns", "xmlns:mstts", "xml:lang"},
	"voice":               {"name", "effect"},
	"prosody":             {"rate", "pitch", "volume", "range", "contour", "duration"},
	"break":               {"time", "strength"},
	"bookmark":            {"mark"},
	"lang":                {"xml:lang"},
	"emphasis":            {"level"},
	"say-as":              {"interpret-as", "format", "detail"},
	"phoneme":             {"alphabet", "ph"},
	"sub":                 {"alias"},
	"p":                   {"class", "xml:lang"},
	"s":                   {"xml:lang"},
	"mstts:express-as":    {"style", "styledegree", "role"},
	"mstts:silence":       {"type", "value"},
	"mstts:audioduration": {"value"},
}

func qualifiedName(name xml.Name) string {
	if name.Space == "" {
		return name.Local
	}
	return name.Space + ":" + name.Local
}

func writeSpeechAttrs(output *strings.Builder, attrs []xml.Attr, allowed []string) {
	var seenMask uint64
	for _, attr := range attrs {
		key := qualifiedName(attr.Name)
		idx := slices.Index(allowed, key)
		if idx < 0 || (seenMask&(1<<uint(idx))) != 0 {
			continue
		}
		if (key == "xmlns" && attr.Value != "http://www.w3.org/2001/10/synthesis") ||
			(key == "xmlns:mstts" && attr.Value != "http://www.w3.org/2001/mstts") {
			continue
		}
		seenMask |= 1 << uint(idx)
		output.WriteString(" " + key + `="` + EscapeBasicXml(attr.Value) + `"`)
	}
}

func EscapeSSML(ssml string) string {
	decoder := xml.NewDecoder(strings.NewReader(ssml))
	var output strings.Builder
	output.Grow(len(ssml))
	var stack []xml.Name
	for {
		start := decoder.InputOffset()
		decoder.Strict = start < int64(len(ssml)) && ssml[start] == '<'
		token, err := decoder.RawToken()
		if err == io.EOF && len(stack) == 0 {
			return output.String()
		}
		if err != nil {
			return EscapeBasicXml(ssml)
		}
		raw := ssml[start:decoder.InputOffset()]
		switch element := token.(type) {
		case xml.CharData:
			output.WriteString(EscapeBasicXml(string(element)))
		case xml.StartElement:
			if len(stack) >= 64 {
				return EscapeBasicXml(ssml)
			}
			stack = append(stack, element.Name)
			tag := qualifiedName(element.Name)
			allowed, ok := speechAttributes[tag]
			if !ok {
				output.WriteString(EscapeBasicXml(raw))
				continue
			}
			output.WriteString("<" + tag)
			writeSpeechAttrs(&output, element.Attr, allowed)
			if strings.HasSuffix(raw, "/>") {
				output.WriteByte('/')
			}
			output.WriteByte('>')
		case xml.EndElement:
			if len(stack) == 0 || stack[len(stack)-1] != element.Name {
				return EscapeBasicXml(ssml)
			}
			stack = stack[:len(stack)-1]
			if raw == "" {
				continue
			}
			tag := qualifiedName(element.Name)
			if _, ok := speechAttributes[tag]; ok {
				output.WriteString("</" + tag + ">")
			} else {
				output.WriteString(EscapeBasicXml(raw))
			}
		}
	}
}

var xmlEscaper = strings.NewReplacer(
	"<", "&lt;",
	">", "&gt;",
	"&", "&amp;",
	"'", "&apos;",
	"\"", "&quot;",
)

func EscapeBasicXml(text string) string {
	return xmlEscaper.Replace(strings.Map(func(char rune) rune {
		if (char < 0x20 && char != '\t' && char != '\n' && char != '\r') ||
			char == 0xfffe || char == 0xffff {
			return '\uFFFD'
		}
		return char
	}, text))
}

func BuildSsml(text, voiceName, rate, pitch, style string) string {
	return `<speak xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="http://www.w3.org/2001/mstts" version="1.0" xml:lang="zh-CN">` +
		`<voice name="` + EscapeBasicXml(voiceName) + `"><mstts:express-as style="` + EscapeBasicXml(style) +
		`" styledegree="1.0" role="default"><prosody rate="` + EscapeBasicXml(rate) +
		`%" pitch="` + EscapeBasicXml(pitch) + `%" volume="50">` + EscapeBasicXml(text) +
		`</prosody></mstts:express-as></voice></speak>`
}
