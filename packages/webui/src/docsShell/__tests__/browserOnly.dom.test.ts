// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { BROWSER_ONLY_GLOBALS } from "../browserOnly";

// The browser-only list is a contract about the BROWSER: a name in it is
// promised to exist there. Under happy-dom `window` exists, so each name can
// be asked of a real global object — a name that is not a browser global
// would classify an example's own typo as "needs a browser" and let a
// broken example pass the build.
// MUT:browser-only-invented — adding a made-up name to the list (say
// `"hikariSecret"`) turns this red.
describe("BROWSER_ONLY_GLOBALS", () => {
  it("names globals a browser defines, and none an example would use as a plain identifier", () => {
    expect(typeof globalThis.window).toBe("object");
    for (const name of BROWSER_ONLY_GLOBALS) {
      expect(name in globalThis.window, name).toBe(true);
    }
    for (const plain of ["Node", "Event", "status", "name", "top", "self", "parent", "open", "close", "length", "origin"]) {
      expect(BROWSER_ONLY_GLOBALS.has(plain), plain).toBe(false);
    }
  });
});
