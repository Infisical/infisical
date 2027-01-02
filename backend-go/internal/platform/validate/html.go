package validate

import (
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// IsSanitizedHTML reports whether DOMPurify's default profile would return content unchanged: it parses
// as HTML, holds no element or attribute DOMPurify strips, and serializes back to the same text the way
// a browser's innerHTML does (so a bare "&" or "<" in the text does not match either).
func IsSanitizedHTML(content string) bool {
	nodes, err := html.ParseFragment(strings.NewReader(content), &html.Node{Type: html.ElementNode, Data: "body", DataAtom: atom.Body})
	if err != nil {
		return false
	}
	var out strings.Builder
	for _, n := range nodes {
		if !serializeSafe(&out, n) {
			return false
		}
	}
	return out.String() == content
}

var forbiddenElements = map[string]bool{
	"script": true, "iframe": true, "frame": true, "frameset": true, "object": true, "embed": true,
	"applet": true, "param": true, "link": true, "meta": true, "base": true, "noscript": true,
	"noembed": true, "noframes": true, "title": true, "xmp": true, "plaintext": true, "math": true, "svg": true,
}

var voidElements = map[string]bool{
	"area": true, "base": true, "br": true, "col": true, "embed": true, "hr": true, "img": true, "input": true,
	"link": true, "meta": true, "source": true, "track": true, "wbr": true,
}

var urlAttributes = map[string]bool{"href": true, "src": true, "action": true, "formaction": true, "xlink:href": true, "background": true}

func serializeSafe(out *strings.Builder, n *html.Node) bool {
	switch n.Type {
	case html.TextNode:
		if n.Parent != nil && n.Parent.Data == "style" {
			out.WriteString(n.Data)
		} else {
			out.WriteString(escapeHTMLText(n.Data))
		}
		return true
	case html.CommentNode:
		out.WriteString("<!--" + n.Data + "-->")
		return true
	case html.ElementNode:
	default:
		return false
	}
	if n.Namespace != "" || forbiddenElements[n.Data] {
		return false
	}
	out.WriteString("<" + n.Data)
	for _, a := range n.Attr {
		key := strings.ToLower(a.Key)
		if a.Namespace != "" || strings.HasPrefix(key, "on") || (urlAttributes[key] && !isSafeURL(a.Val)) {
			return false
		}
		out.WriteString(" " + a.Key + `="` + escapeHTMLAttr(a.Val) + `"`)
	}
	out.WriteString(">")
	if voidElements[n.Data] {
		return n.FirstChild == nil
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if !serializeSafe(out, c) {
			return false
		}
	}
	out.WriteString("</" + n.Data + ">")
	return true
}

func isSafeURL(value string) bool {
	trimmed := strings.ToLower(strings.Map(func(r rune) rune {
		if r <= ' ' {
			return -1
		}
		return r
	}, value))
	return !strings.HasPrefix(trimmed, "javascript:") && !strings.HasPrefix(trimmed, "vbscript:") &&
		!strings.HasPrefix(trimmed, "data:")
}

var textEscaper = strings.NewReplacer("&", "&amp;", "\u00a0", "&nbsp;", "<", "&lt;", ">", "&gt;")
var attrEscaper = strings.NewReplacer("&", "&amp;", "\u00a0", "&nbsp;", `"`, "&quot;")

func escapeHTMLText(s string) string { return textEscaper.Replace(s) }
func escapeHTMLAttr(s string) string { return attrEscaper.Replace(s) }
