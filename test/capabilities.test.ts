import { describe, expect, it } from "vite-plus/test";

import { capabilities } from "../src/capabilities.ts";

describe("the capabilities of HELLO", () => {
  it("name the features that the pages can check", () => {
    for (const name of [
      "scan",
      "locations",
      "scan-name",
      "scan-dismiss-all",
      "scan-stage",
      "import-archivist",
      "scan-account",
      "scan-edit-location",
      "mv-record-sync",
      "scan-archivist",
      "scan-assign",
    ]) {
      expect(capabilities).toContain(name);
    }
    expect(new Set(capabilities).size).toBe(capabilities.length);
  });
});
