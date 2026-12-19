// Agent activity table for the console: polls /mcp-activity.json every
// 5 s while mounted (the dev server mutates the feed as agents call MCP
// tools) and degrades to a hint when the feed is absent. Formerly
// AgentActivity.vue — the SFC moved to TSX + a side SCSS file (family
// form); logic and rendered tree unchanged. The scoped style block is
// reproduced nested under the component's own root class so the rules
// still apply only inside `.agent-activity` (scoped-data-v semantics).
import { computed, defineComponent, onBeforeUnmount, onMounted, ref } from "vue";
import { HkTable } from "@celestia-island/hikari";
import "./AgentActivity.scss";

interface ActivityEntry {
  ts: string;
  tool: string;
  ok: boolean;
  detail: string;
}

/** One rendered row: the feed entry plus a composite key (the feed carries
 *  no id, and two calls can share a timestamp). */
export interface ActivityRow extends ActivityEntry {
  rowKey: string;
}

/** The composite identity, as a module-scope export so it is testable
 *  without reaching into the component: HkTable reads ONE field, and a
 *  bare timestamp would collide for two calls in the same second. */
/** The field HkTable is told to read the identity from. Exported beside the
 *  builder so a test can pin the two together: a builder that mints a
 *  composite key is useless if the table is pointed at another field (it
 *  silently falls back to the row index, which the DOM cannot show). */
export const ACTIVITY_ROW_KEY = "rowKey";

export function activityRowsOf(entries: ActivityEntry[]): ActivityRow[] {
  return entries.map((e, i) => ({ ...e, [ACTIVITY_ROW_KEY]: `${e.ts}-${i}` }));
}

export default defineComponent({
  name: "AgentActivity",
  setup() {
    const entries = ref<ActivityEntry[]>([]);
    /* Standard HkTable column set (2026-12-19 sweep): the console's activity
     * feed was a hand-rolled <table>. A plain constant, not a computed: the
     * titles are literal English (this is a developer surface with no i18n
     * and no in-place locale switch), so there is nothing to recompute. */
    const activityColumns = [
      { key: "ts", title: "Time (UTC)" },
      { key: "tool", title: "Tool" },
      { key: "ok", title: "Result" },
      { key: "detail", title: "Detail" },
    ];
    const activityRows = computed<ActivityRow[]>(() => activityRowsOf(entries.value));
    const available = ref(true);
    const error = ref("");
    let timer: ReturnType<typeof setInterval> | undefined;

    async function refresh() {
      try {
        const res = await fetch("/mcp-activity.json", { cache: "no-store" });
        if (!res.ok) {
          available.value = false;
          entries.value = [];
          return;
        }
        available.value = true;
        const data = (await res.json()) as ActivityEntry[];
        entries.value = Array.isArray(data) ? data : [];
        error.value = "";
      } catch (e) {
        available.value = false;
        error.value = e instanceof Error ? e.message : String(e);
      }
    }

    onMounted(() => {
      refresh();
      // Poll every 5 s while the tab is open; the dev server mutates the
      // feed as agents call MCP tools.
      timer = setInterval(refresh, 5000);
    });
    onBeforeUnmount(() => {
      if (timer) clearInterval(timer);
    });

    return () => (
      <div class="agent-activity">
        <h2>Agent Activity</h2>
        {!available.value ? (
          <p class="hint"> No activity feed at <code>/mcp-activity.json</code> — start the dev server with <code>lagrange dev --mcp --port N</code> and open this console through it. </p>
        ) : entries.value.length === 0 ? (
          <p class="hint"> No tool calls recorded yet. Call any MCP tool (<code>docs.search</code>, <code>docs.write</code>, …) from an agent. </p>
        ) : (
          <HkTable
            // copyCells is OFF: the hand-rolled table had no copy layer, and
            // the library's would push a success/failure toast through a host
            // this console entry does not mount (HkToast): a silent write.
            size="sm"
            columns={activityColumns}
            rows={activityRows.value}
            rowKey={ACTIVITY_ROW_KEY}
            total={entries.value.length}
            copyCells={false}
          >
            {{
              "cell-ts": ({ row }: { row: ActivityRow }) => (
                <span class="mono">{row.ts}</span>
              ),
              "cell-tool": ({ row }: { row: ActivityRow }) => (
                <code>{row.tool}</code>
              ),
              "cell-ok": ({ row }: { row: ActivityRow }) => (
                <span class={row.ok ? "ok" : "fail"}>{row.ok ? "ok" : "error"}</span>
              ),
              "cell-detail": ({ row }: { row: ActivityRow }) => (
                <span class="detail">{row.detail}</span>
              ),
            }}
          </HkTable>
        )}
      </div>
    );
  },
});
