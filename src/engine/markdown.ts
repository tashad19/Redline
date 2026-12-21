/** Text lines placed in a fenced block; a fence inside the text is neutralised so it cannot end the block early. */
export function fence(lines: readonly string[]): string {
  return ["```text", ...lines.map((line) => line.replaceAll("```", "'''")), "```"].join("\n");
}

/** Untrusted text (PR titles, job names, branches) placed in a Markdown line: one line, with link and HTML syntax neutralised. */
export function inline(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[\\`[\]<>]/g, (char) => `\\${char}`)
    .trim();
}

/** A URL from GitHub is only linked when it is plain http(s); anything else is shown as text. */
export function link(label: string, url: string): string {
  return /^https?:\/\/[^\s()<>]+$/.test(url) ? `[${label}](${url})` : label;
}
