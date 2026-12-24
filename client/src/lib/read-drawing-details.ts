import { newRead, observe } from "./drawing-trace";
import { readDrawingTitleBlocks, titleBlockLinesFromLayout, type SheetText } from "@shared/drawing-title-block";

const MAX_PAGES_PER_FILE = 128;
const MAX_PACK_PAGES = 240;
const MAX_FRAGMENTS_PER_PAGE = 12000;
const PAGE_TIMEOUT_MS = 45000;

export async function readDrawingDetails(files: File[], signal: AbortSignal, progress?: (s:string)=>void) {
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
  const trace=newRead()
  for (const [index,file] of Array.from(files.entries())) {
    const number=index+1
    progress?.("Opening PDF "+number+" of "+files.length+" · "+file.name)
    if (signal.aborted) break;
    const data = new Uint8Array(await file.arrayBuffer());
    if (signal.aborted) break;
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),v=>v.toString(16).padStart(2,'0')).join('')
    const previous=trace.hashes.indexOf(digest)
    trace.hashes.push(digest)
    if(previous>=0){
      trace.warnings.push(file.name+" duplicates file "+(previous+1)+". Counted once.")
      continue
    }
    if(signal.aborted)break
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
        const count=Math.min(pdf.numPages,MAX_PAGES_PER_FILE,MAX_PACK_PAGES-trace.pages.length)
        if(count<pdf.numPages){
          partial.push(file.name)
          trace.warnings.push(file.name+" · "+(pdf.numPages-count)+" pages outside the reading limit.")
        }
        const front=Math.ceil(count/2)
        for(let i=0;i<count;i++){
          const pageNumber=i<front?i+1:pdf.numPages-count+i+1
          progress?.("PDF "+number+" of "+files.length+" · "+file.name+" · page "+pageNumber+" of "+pdf.numPages)
          if (signal.aborted) return;
          const page = await pdf.getPage(pageNumber);
          const text = await page.getTextContent();
          if(signal.aborted)return
          const printed=text.items.flatMap(item=>"str" in item&&item.str.trim()?[item.str.trim()]:[])
          observe(trace,number,file.name,pageNumber,printed.slice(0,MAX_FRAGMENTS_PER_PAGE).join(" "),printed.length>MAX_FRAGMENTS_PER_PAGE)
          if(printed.length>MAX_FRAGMENTS_PER_PAGE)trace.warnings.push(file.name+" page "+pageNumber+" has more text than can be displayed.")
          page.cleanup()
          // Preserve the original title-block sample on long reports.
          if(pageNumber>12&&pageNumber<=pdf.numPages-12)continue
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
      if(!signal.aborted)trace.warnings.push(file.name+" · reading stopped. Check unread pages, PDF permissions or a damaged file.")
      if (foundText && !signal.aborted) partial.push(file.name);
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      await task.destroy().catch(() => undefined);
    }
    if (!signal.aborted && !foundText) unreadable.push(file.name);
  }
  return { trace, fields: readDrawingTitleBlocks(sheets), unreadable, partial: Array.from(new Set(partial)).filter(file => !unreadable.includes(file)) };
}
