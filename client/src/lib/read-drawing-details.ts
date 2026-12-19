import { readDrawingTitleBlocks, titleBlockLinesFromLayout, type SheetText } from "@shared/drawing-title-block";

const MAX_PAGES_PER_FILE = 24;
const MAX_FRAGMENTS_PER_PAGE = 12000;
const PAGE_TIMEOUT_MS = 12000;

export async function readDrawingDetails(files: File[], signal: AbortSignal) {
  // Lazy-load the browser worker only for PDF packs. It receives local bytes,
  // not a URL. No documents are sent to a third-party or to the draft API here.
  const [{ getDocument, GlobalWorkerOptions }, { default: workerUrl }] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  GlobalWorkerOptions.workerSrc = workerUrl;
  const sheets: SheetText[] = [];
  const unreadable: string[] = [];
  const partial: string[] = [];
  for (const file of files) {
    if (signal.aborted) break;
    const data = new Uint8Array(await file.arrayBuffer());
    if (signal.aborted) break;
    const task = getDocument({ data, enableXfa: false, stopAtErrors: true });
    const stop = () => { void task.destroy().catch(() => undefined); };
    signal.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let foundText = false;
    try {
      // A capped read is explicitly marked as partial. Sample both ends
      // when more pages exist, since cover and final sheets may differ.
      const read = async () => {
        const pdf = await task.promise;
        const slots = pdf.numPages <= MAX_PAGES_PER_FILE
          ? Array.from({ length: pdf.numPages }, (_, i) => i + 1)
          : [...Array.from({ length: 12 }, (_, i) => i + 1), ...Array.from({ length: 12 }, (_, i) => pdf.numPages - 11 + i)];
        if (slots.length < pdf.numPages) partial.push(file.name);
        for (const pageNumber of slots) {
          if (signal.aborted) return;
          const page = await pdf.getPage(pageNumber);
          const text = await page.getTextContent();
          const fragments = text.items.flatMap(item => "str" in item && item.str.trim()
            && Math.abs(item.transform[1]) < Math.max(1, Math.abs(item.transform[0]) * 0.12)
            && item.transform[0] > 0
            ? [{ text: item.str, x: item.transform[4], y: item.transform[5], width: item.width, height: item.height || 8 }] : []);
          if (fragments.length > MAX_FRAGMENTS_PER_PAGE) partial.push(file.name);
          const lines = titleBlockLinesFromLayout(fragments.slice(0, MAX_FRAGMENTS_PER_PAGE));
          if (fragments.some(fragment => /[a-z\d]/i.test(fragment.text))) {
            foundText = true;
            sheets.push({ name: file.name, page: pageNumber, lines });
          } else {
            // Do not infer a name from a scan or filename.
            partial.push(file.name);
          }
        }
      };
      await Promise.race([read(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { stop(); reject(new Error("Drawing reading timed out")); }, PAGE_TIMEOUT_MS);
      })]);
    } catch {
      if (foundText && !signal.aborted) partial.push(file.name);
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      await task.destroy().catch(() => undefined);
    }
    if (!signal.aborted && !foundText) unreadable.push(file.name);
  }
  return { fields: readDrawingTitleBlocks(sheets), unreadable, partial: Array.from(new Set(partial)).filter(file => !unreadable.includes(file)) };
}
