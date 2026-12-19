import assert from "node:assert/strict";
import test from "node:test";
import { readDrawingTitleBlocks, titleBlockLinesFromLayout } from "../shared/drawing-title-block.ts";

function page(name: string, lines: string[], page = 1) { return { name, lines, page }; }

test("reads only clearly labelled details and keeps page evidence", () => {
  const result = readDrawingTitleBlocks([
    page("plan.pdf", ["Architect: Design Studio", "Address: 1 Studio Street, London SE1 7AB", "Project Title", "Maple Annex", "Client: Casey Example", "Site Address: 16 Maple Road", "London se24 9ab", "Scale: 1:50"], 2),
    page("roof.pdf", ["Client Name:", "CASEY EXAMPLE", "Site: 16 Maple Road, London SE249AB"]),
  ]);
  assert.deepEqual(result.projectTitle, [{ value: "Maple Annex", evidence: [{ file: "plan.pdf", page: 2 }] }]);
  assert.deepEqual(result.clientName, [{ value: "Casey Example", evidence: [{ file: "plan.pdf", page: 2 }, { file: "roof.pdf", page: 1 }] }]);
  assert.equal(result.location.length, 1);
  assert.equal(result.location[0].value, "16 Maple Road, London SE24 9AB");
});

test("shows conflicting sites and client names without choosing a majority", () => {
  const result = readDrawingTitleBlocks([
    page("plan.pdf", ["Client: Casey Example", "Site: 16 Maple Road, London SE24 9AB"]),
    page("same.pdf", ["Client: Casey Example", "Site: 16 Maple Road, London SE24 9AB"]),
    page("different.pdf", ["Client: Morgan Example", "Site: 18 Maple Road, London SE24 9AB"]),
  ]);
  assert.equal(result.clientName.length, 2);
  assert.equal(result.location.length, 2);
});

test("does not treat filenames, unlabelled notes or an architect as a client or site", () => {
  const result = readDrawingTitleBlocks([
    page("16 Maple Road, Casey Example.pdf", ["Casey Example attended", "Architect: Acme", "Address: 1 Studio Street, London SE1 7AB", "Client:", "Drawn By: JD", "Project Title: TBC", "Site: N/A"]),
  ]);
  assert.deepEqual(result, { projectTitle: [], location: [], clientName: [] });
});

test("empty scan text stays missing", () => {
  assert.deepEqual(readDrawingTitleBlocks([page("scan.pdf", [])]), { projectTitle: [], location: [], clientName: [] });
});

test("reassembles separated CAD title-block cells and never fills a blank client dash", () => {
  const f = (text: string, x: number, y: number, width: number) => ({ text, x, y, width, height: 6 });
  const lines = titleBlockLinesFromLayout([
    f("Drawing No.", 1067, 66.9, 34), f("Client", 999, 120.8, 14), f("Project", 999, 111.3, 17),
    f("Project Description", 999, 45.2, 52), f("-", 1024, 111.1, 2),
    f("16 Maple Road London SE24 9AB", 1035, 111.1, 100),
    f("-", 1020, 120.6, 2), f("- Rear Extension", 1050, 31.5, 46),
  ]);
  const read = readDrawingTitleBlocks([page("CAD drawing.pdf", lines)]);
  assert.deepEqual(read.clientName, []);
  assert.equal(read.location[0].value, "16 Maple Road London SE24 9AB");
  assert.equal(read.projectTitle[0].value, "Rear Extension");
  assert.deepEqual(read.location[0].evidence, [{ file: "CAD drawing.pdf", page: 1 }]);
});
