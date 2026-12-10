/**
 * Text from Discord must never read as a label or as a claude-discord prompt. Any "[" that opens
 * "[Discord" or "[claude-discord" (any case, any spacing) becomes a fullwidth "［", so the session
 * sees "［Discord #x · Ana (owner)]" as quoted text. Other brackets are left alone.
 */
export function neutralise(text: string): string {
  return text.replace(/\[(?=[\s\u200b-\u200d\u2060\ufeff]*(?:claude-)?discord)/gi, '［')
}

/**
 * A name inside the label (person, channel, thread, attachment): one line, and no ASCII brackets or
 * parentheses, which are swapped for their fullwidth forms, so "(owner)" in a display name or a thread
 * named like a label cannot look like part of the real label.
 */
export function cleanName(name: string): string {
  return name
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
    .replace(/\(/g, '（')
    .replace(/\)/g, '）')
}
