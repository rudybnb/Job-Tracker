export type DetailField = "projectTitle" | "location" | "clientName";
export type SheetText = { name: string; page: number; lines: string[] };
export type Evidence = { file: string; page: number };
export type Candidate = { value: string; evidence: Evidence[] };
export type Reading = Record<DetailField, Candidate[]>;

export const EMPTY_DRAWING_READING: Reading = { projectTitle: [], location: [], clientName: [] };

const LABELS: Array<[DetailField, string]> = [
  ["clientName", "(?:client(?:\\s+name)?|employer)"],
  ["location", "(?:project\\s+site(?:\\s+address)?|site(?:\\s+(?:address|location))?|project\\s+(?:address|location)|property\\s+address)"],
  ["projectTitle", "(?:project(?:\\s+(?:title|name|description))?|scheme\\s+title)"],
];
const OTHER_LABEL = /^(?:architect|designer|drawn by|checked by|revision|scale|drawing(?:\s+(?:no|number|title|status))?|consultant|date|status|copyright|notes|contact|registered office|office address|address|sheet(?:\s+no)?|tel|email)(?:\s*[:：]|$)/i;
const UK_POSTCODE_END = /\b(?:GIR\s*0AA|[A-PR-UWYZ]\d[\dA-HJKPSTUW]?\s*\d[ABD-HJLNP-UW-Z]{2}|[A-PR-UWYZ][A-HK-Y]\d[\dABEHMNPRVWXY]?\s*\d[ABD-HJLNP-UW-Z]{2})\s*$/i;
const blank = /^(?:n\/?a|tbc|to be confirmed|not stated|unknown|none|\W+)$/i;
const clean = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim();
function labelFor(line: string): { field: DetailField; value: string; blankDash: boolean } | undefined {
  for (const [field, base] of LABELS) {
    const match = line.match(new RegExp(`^${base}(?:\\s*([:：–—-])\\s*(.*))?$`, "i"));
    if (match) return { field, value: clean(match[2] ?? ""), blankDash: !!match[1] && /[–—-]/.test(match[1]) && !clean(match[2] ?? "") };
  }
}
const isControl = (line: string) => !!labelFor(line) || OTHER_LABEL.test(line)
  || /^project\s*(?:no\.?|number|ref(?:erence)?)(?:\s|$)/i.test(line);

export type TextFragment = { text: string; x: number; y: number; width: number; height: number };
type Span = TextFragment & { end: number };

/** Rejoin printed labels and values by their baseline, not the PDF stream order. */
export function titleBlockLinesFromLayout(fragments: TextFragment[]): string[] {
  const sorted = fragments.filter(f => f.text.trim()).sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: TextFragment[][] = [];
  for (const item of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last[0].y - item.y) <= Math.max(1.4, Math.min(last[0].height, item.height) * 0.26)) last.push(item);
    else rows.push([item]);
  }
  const spans: Span[] = [];
  for (const row of rows) {
    let curr: Span | undefined;
    for (const frag of row.sort((a,b) => a.x - b.x)) {
      const gap = curr ? frag.x - curr.end : Infinity;
      if (!curr || gap > Math.max(28, frag.height * 3.8)) {
        curr = {...frag, end:frag.x + frag.width};
        spans.push(curr);
      } else {
        curr.text += (gap > 0.38 && !/\s$/.test(curr.text) && !/^\s/.test(frag.text) ? " " : "") + frag.text;
        curr.end = Math.max(curr.end, frag.x + frag.width);
      }
    }
  }
  return spans.flatMap(record => {
    const line = clean(record.text);
    const label = labelFor(line);
    if (!label) return [];
    if (label.value || label.blankDash) return [line]; // A printed blank dash never takes text from another field.
    const value = spans.find(next => next !== record && record.y - next.y > 2
      && record.y - next.y <= Math.max(18, record.height * 2.8)
      && next.x >= record.x - 4 && next.x <= record.end + Math.max(12, record.height * 1.4)
      && clean(next.text));
    if (!value || isControl(clean(value.text))) return [];
    const nextLine = clean(value.text).replace(/^[-–—]\s*/, "");
    return nextLine ? [`${line.replace(/[:：]$/, "")}: ${nextLine}`] : [];
  });
}

export function readDrawingTitleBlocks(pages: SheetText[]): Reading {
  const readings: Record<DetailField, Map<string, Candidate>> = {
    projectTitle: new Map(), location: new Map(), clientName: new Map(),
  };
  for (const page of pages) {
    const lines = page.lines.map(clean).filter(Boolean);
    for (let index = 0; index < lines.length; index++) {
      const match = labelFor(lines[index]);
      if (!match) continue;
      let end = index + 1;
      let value = match.value;
      if (!value) {
        if (match.blankDash || !lines[end] || isControl(lines[end])) continue;
        value = lines[end++];
      }
      // Some plans use “Project” as the address field, with a separate description.
      const field = match.field === "projectTitle" && /^project\s*[:：–—-]/i.test(lines[index])
        && /^\d+[a-z]?(?:[-–]\d+)?\s/i.test(value) && UK_POSTCODE_END.test(value)
        ? "location" : match.field;
      // A site line can wrap; only join the adjacent short continuation if
      // it visibly finishes in a postcode, never pick a random postcode on the sheet.
      if (field === "location" && !UK_POSTCODE_END.test(value)) {
        for (let count = 0; count < 2; count++) {
          const continuation = lines.slice(end, end + count + 1);
          if (continuation.length !== count + 1 || continuation.some(line => isControl(line) || line.length > 70)) break;
          if (UK_POSTCODE_END.test(continuation[continuation.length - 1])) {
            value = `${value}, ${continuation.join(", ")}`;
            break;
          }
        }
      }
      if (value.length < 2 || value.length > 200 || blank.test(value) || isControl(value)) continue;
      if (field === "location") {
        value = value.replace(UK_POSTCODE_END, postcode => {
          const compact = postcode.replace(/\s+/g, "").toUpperCase();
          return `${compact.slice(0, -3)} ${compact.slice(-3)}`;
        });
      }
      // Drop cosmetic punctuation differences only. Never merge different street numbers, names or postcodes.
      const key = value.toLowerCase().replace(/[.,]+/g, " ").replace(/\s+/g, " ").trim();
      const prior = readings[field].get(key) ?? { value, evidence: [] };
      if (!prior.evidence.some(e => e.file === page.name && e.page === page.page)) {
        prior.evidence.push({ file: page.name, page: page.page });
      }
      readings[field].set(key, prior);
    }
  }
  return {
    projectTitle: Array.from(readings.projectTitle.values()),
    location: Array.from(readings.location.values()),
    clientName: Array.from(readings.clientName.values()),
  };
}
