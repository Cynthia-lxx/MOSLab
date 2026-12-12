/* textfilter — shared predicate for the search/filter boxes: a term that
 * compiles as a regular expression filters by it (case-insensitive); anything
 * that does not compile falls back to a plain substring match. */

export function makeMatcher(term) {
  const q = String(term ?? "").trim();
  if (!q) return null;
  try {
    const re = new RegExp(q, "i");
    return (s) => re.test(String(s));
  } catch {
    const lower = q.toLowerCase();
    return (s) => String(s).toLowerCase().includes(lower);
  }
}
