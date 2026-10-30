function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** A small markdown subset: links, code, bold, and italic. The result is an HTML fragment. */
export function markdownToHtml(markdown) {
  let html = escapeHtml(markdown);
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  html = html.replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  html = html.replace(/(^|[\s(])_([^_\n]+)_/g, "$1<em>$2</em>");
  return html.replace(/\r\n|\r|\n/g, "<br>");
}

export function markdownToPlain(markdown) {
  return String(markdown)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1$2")
    .replace(/(^|[\s(])_([^_\n]+)_/g, "$1$2");
}

function edgeSpaceSpan(spaces) {
  return `<span style="white-space:pre">${spaces}</span>`;
}

/** HTML drops a leading or trailing space. Keep those edges as normal spaces. */
export function preserveEdgeSpaces(value) {
  const text = String(value);
  let start = 0;
  while (start < text.length && text[start] === " ") start += 1;
  let end = text.length;
  while (end > start && text[end - 1] === " ") end -= 1;
  if (start === 0 && end === text.length) return text;
  const lead = text.slice(0, start);
  const trail = text.slice(end);
  return `${lead ? edgeSpaceSpan(lead) : ""}${text.slice(start, end)}${trail ? edgeSpaceSpan(trail) : ""}`;
}

export function htmlToPlain(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"");
}
