const LINES = 3;
const LENGTH = 240;

/** With its label, in which brackets are escaped or come in pairs. */
const DIRECTIVE =
  /:{1,3}[a-z][\w-]*\[(?:\\.|[^[\]\\]|\[(?:\\.|[^[\]\\])*\])*\](\{[^}]*\})?/gi;

/**
 * The first lines of a description without its Markdown. What a directive names is left out: its label may be the title
 * of something that the reader does not see.
 */
export function excerpt(markdown: string): string {
  const lines = markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(DIRECTIVE, "…")
    .replace(/:{1,3}[a-z][\w-]*\{[^}]*\}/gi, "…")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, "")
        .replace(/^[\s|:=-]+$|^\s*(```|~~~|:::).*$/, "")
        .replace(/(\*\*|__|~~|`)/g, "")
        .trim(),
    )
    .filter(Boolean)
    .slice(0, LINES)
    .join("\n");
  return lines.length > LENGTH ? `${lines.slice(0, LENGTH)}…` : lines;
}
