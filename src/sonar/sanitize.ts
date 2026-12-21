/**
 * Text from SonarQube (issue messages, file paths, branch names) is data written by whoever wrote the code under analysis.
 * It is stripped of control characters, collapsed to one line and bounded before it is stored, so it cannot smuggle a
 * line break, an escape sequence or a huge payload into a checkpoint, a log or a report. It is never sent to a model.
 */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function cleanOrNull(value: unknown, max: number): string | null {
  const text = cleanText(value, max);
  return text === "" ? null : text;
}
