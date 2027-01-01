/**
 * Real module: the external file slots of a ModelBuilder (`filePathGet`, `filePathSet`).
 */
import { describe, it, expect } from "vitest";
import { built, load, title } from "./load.js";

describe.skipIf(!built)(title("real module: external file slots"), () => {
  it("names the one detailed report file for every LID unit", async () => {
    const { mod, pkg } = await load();
    using m = new pkg.ModelBuilder(mod);
    expect(m.filePathGet(pkg.FilePathRole.LID_REPORT_ALL).original).toBe("");
    m.filePathSet(pkg.FilePathRole.LID_REPORT_ALL, "lids.txt");
    expect(m.filePathGet(pkg.FilePathRole.LID_REPORT_ALL).original).toBe("lids.txt");
  });
});
