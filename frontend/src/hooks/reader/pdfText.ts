const EAST_ASIAN_BOUNDARY =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}][\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function pdfSpanSeparator(previous: string, next: string): string {
  const boundary = previous.slice(-1) + next.charAt(0);
  return /\s/.test(boundary) || EAST_ASIAN_BOUNDARY.test(boundary) ? '' : ' ';
}
