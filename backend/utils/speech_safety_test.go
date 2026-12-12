package utils

import (
	"encoding/xml"
	"strings"
	"testing"
)

func TestSpeechMarkupBoundaries(t *testing.T) {
	for _, test := range []struct{ input, want string }{
		{`<speak>A &amp; B & C &#x4e2d;</speak>`, `<speak>A &amp; B &amp; C 中</speak>`},
		{`<voice name='a&quot;b' name="second" src="remote" xml:base="other"/>`,
			`<voice name="a&quot;b"/>`},
		{`<speak xmlns="other" xmlns:mstts="other"><p rate="1">ok</p></speak>`,
			`<speak><p>ok</p></speak>`},
		{`<speak><!--hidden--><?test value?><![CDATA[<break/>]]></speak>`,
			`<speak>&lt;break/&gt;</speak>`},
		{`<!DOCTYPE speak [<!ENTITY x "value">]><speak>&x;</speak>`, `<speak>&amp;x;</speak>`},
		{`<speak><audio src="other"/></speak>`, `<speak>&lt;audio src=&quot;other&quot;/&gt;</speak>`},
	} {
		got := EscapeSSML(test.input)
		if got != test.want {
			t.Errorf("EscapeSSML(%q) = %q, want %q", test.input, got, test.want)
		}
	}
	for _, input := range []string{
		`<speak><p>text</speak>`, `</p>`, `<voice name="unfinished`, `<speak>text`,
		`<voice name=unquoted>text</voice>`, `<break time/>`,
		`<speak>a & b <break/><voice name=bad>c</voice></speak>`,
		strings.Repeat("<s>", 65) + strings.Repeat("</s>", 65),
	} {
		if got := EscapeSSML(input); got != EscapeBasicXml(input) {
			t.Errorf("malformed markup remained active: %q", got)
		}
	}
}

func TestPlainSpeechReplacesInvalidXML(t *testing.T) {
	var result struct {
		Voice struct {
			Text string `xml:"express-as>prosody"`
		} `xml:"voice"`
	}
	speech := BuildSsml("A\x00B\ufffe\t\nC", "a\x01", "0", "0", "general")
	if err := xml.Unmarshal([]byte(speech), &result); err != nil || result.Voice.Text != "A�B�\t\nC" {
		t.Fatalf("unexpected speech %q: %v", speech, err)
	}
}
