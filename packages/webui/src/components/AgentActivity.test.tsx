// @vitest-environment happy-dom
/**
 * The console's agent-activity feed — asserted on the component's REAL
 * mounted output with `fetch` stubbed.
 *
 * WHY: before this suite nothing imported AgentActivity, so every gate was
 * blind to it — a review round reordered its columns, dropped the Detail
 * column, weakened the composite row key to the bare timestamp and rewired
 * the `rowKey` prop, and the full suite stayed green (only a deleted import
 * went red, through the type checker). The feed is this component's whole
 * output, so it gets a rendered pin.
 *
 *  - `MUT:activity-columns` — four columns in order (time / tool / result /
 *    detail), the tool keeps its code face and the result its ok/fail class;
 *  - `MUT:activity-rowkey` — two entries sharing a timestamp carry DIFFERENT
 *    row keys (the feed has no id; asserted on the row builder, since the DOM
 *    cannot show a duplicate key);
 *  - `MUT:activity-rowkey-prop` — the table is BOUND to the field the builder
 *    mints under (a `rowKey` typed elsewhere silently falls back to the row
 *    index — a source pin, the DOM cannot show it);
 *  - `MUT:activity-copy-off` — the table does not opt into the library's
 *    click-to-copy layer (no toast host in this console entry);
 *  - `MUT:activity-detail-clip` — the detail span is a BLOCK box: `max-width`
 *    is inert on an inline element, and an inline detail stretched the table
 *    to thousands of pixels and raised a horizontal scrollbar.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp, type App } from "vue";

import AgentActivity, { ACTIVITY_ROW_KEY, activityRowsOf } from "./AgentActivity.tsx";

const FEED = [
  { ts: "12:00:00", tool: "docs.search", ok: true, detail: "3 hits" },
  { ts: "12:00:00", tool: "docs.write", ok: false, detail: "EACCES" },
];

describe("AgentActivity", () => {
  let app: App | undefined;
  let container: HTMLElement | undefined;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    app?.unmount();
    app = undefined;
    container?.remove();
    container = undefined;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  async function mountFeed(): Promise<HTMLElement> {
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => FEED })) as unknown as typeof fetch;
    container = document.createElement("div");
    document.body.appendChild(container);
    app = createApp(AgentActivity as never);
    app.mount(container);
    // The mount refresh is one awaited fetch + json; flush microtasks.
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    return container;
  }

  function rows(root: HTMLElement): HTMLElement[] {
    const table = root.querySelector("table");
    expect(table, "the activity table must render").not.toBeNull();
    return [...table!.querySelectorAll<HTMLElement>("tbody tr")];
  }

  it("renders the four columns in order with their faces", async () => {
    const root = await mountFeed();
    const headers = [...root.querySelectorAll("thead th")].map((th) => th.textContent?.trim());
    expect(headers).toEqual(["Time (UTC)", "Tool", "Result", "Detail"]);
    const first = rows(root)[0]!;
    const cells = [...first.querySelectorAll("td")];
    expect(cells.map((td) => td.textContent?.trim())).toEqual(["12:00:00", "docs.search", "ok", "3 hits"]);
    expect(cells[0]!.querySelector("span.mono")).not.toBeNull();
    expect(cells[1]!.querySelector("code")).not.toBeNull();
    expect(cells[2]!.querySelector("span.ok")).not.toBeNull();
    expect(cells[3]!.querySelector("span.detail")).not.toBeNull();
    const second = rows(root)[1]!;
    expect(second.querySelectorAll("td")[2]!.querySelector("span.fail")).not.toBeNull();
  });

  it("keeps the table's copy layer off", async () => {
    // Without a HkToast host in this console entry the library's copy layer
    // would be a silent write. (The row-key BINDING is pinned by the source
    // test below, not here: a retargeted `rowKey` leaves this green.)
    // MUT:activity-copy-off — removing copyCells={false} reddens this.
    const root = await mountFeed();
    const table = root.querySelector("table")!;
    expect(table.hasAttribute("data-copy-cells"), "the feed must not opt into click-to-copy").toBe(false);
    // A slot cell is the only shape that renders here, so the identity is
    // read back through the rows the DOM drew: both same-second entries are
    // present, and the builder above proves their keys differ.
    expect(rows(root)).toHaveLength(2);
  });

  it("points the table at the field the builder mints", () => {
    // The builder is pinned above and the field name is a shared constant,
    // but the BINDING is what makes them meet: a `rowKey` typed as some other
    // string silently falls back to the row index (the DOM cannot show it),
    // and the composite key would then be minted for nothing.
    // MUT:activity-rowkey-prop — typing a literal field here reddens this.
    const src = readFileSync(join(import.meta.dirname, "AgentActivity.tsx"), "utf8");
    expect(src).toMatch(/rowKey=\{ACTIVITY_ROW_KEY\}/);
    expect(src).not.toMatch(/rowKey="(ts|tool|detail)"/);
  });

  it("keeps the detail cell a block box so its width cap bites", () => {
    // Asserted on the sheet: the cap only works on a block-level box, and the
    // hand-rolled rule rode the <td> (a table cell honours max-width).
    // MUT:activity-detail-clip — dropping `display: block` reddens this.
    const sheet = readFileSync(join(import.meta.dirname, "AgentActivity.scss"), "utf8");
    const detail = sheet.match(/\.detail\s*\{([^}]*)\}/);
    expect(detail, "the .detail rule must exist").toBeTruthy();
    expect(detail![1]).toMatch(/display:\s*block/);
    expect(detail![1]).toMatch(/max-width:\s*24rem/);
    expect(detail![1]).toMatch(/text-overflow:\s*ellipsis/);
  });

  it("gives entries sharing a timestamp distinct row keys", async () => {
    // A rendered row count cannot see a duplicate key (the DOM draws one <tr>
    // per item; the collapse shows only in a later keyed patch), so the
    // identity is asserted on the row builder the table feeds from.
    // MUT:activity-rowkey — reverting to the bare timestamp reddens this.
    const root = await mountFeed();
    expect(rows(root)).toHaveLength(2);
    // The builder mints the key under the SAME field the table reads it from,
    // so the two cannot drift apart.
    expect(Object.keys(activityRowsOf(FEED)[0]!)).toContain(ACTIVITY_ROW_KEY);
    const keys = activityRowsOf(FEED).map((r) => r[ACTIVITY_ROW_KEY]);
    expect(new Set(keys).size).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
  });
});
