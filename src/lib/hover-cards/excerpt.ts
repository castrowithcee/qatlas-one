const LINES = 3;
const LENGTH = 240;
/** What is read of a long description, as the expressions below take ever longer. */
const READ = 8000;

/** With its label, in which brackets are escaped or come in pairs. */
const DIRECTIVE =
  /:{1,3}[a-z][\w-]*\[(?:\\.|[^[\]\\]|\[(?:\\.|[^[\]\\])*\])*\](\{[^}]*\})?/gi;

/**
 * The first lines of a description without its Markdown. What a directive names is left out: its label may be the title
 * of something that the reader does not see.
 */
export function excerpt(markdown: string): string {
  const start = markdown.slice(0, READ);
  // Not half a directive, whose label would stay.
  const whole =
    start.length < markdown.length && start.includes("\n")
      ? start.slice(0, start.lastIndexOf("\n"))
      : start;
  const lines = whole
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
