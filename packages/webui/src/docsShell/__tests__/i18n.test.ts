// @vitest-environment happy-dom
// The lagrange chrome strings (src/docsShell/i18n.ts): eleven locales, one
// key set. The table is typed against DOCS_UI_KEYS, so a MISSING key fails
// vue-tsc — but a key whose value was pasted from the wrong locale compiles
// cleanly and shows every reader of that language a sentence in another
// language. `liveUnavailable` shipped exactly that way for eight locales
// (2026-12-03): every table carried the zh-Hant sentence.
import { describe, expect, it } from "vitest";
import { useI18n } from "@celestia-island/hikari";
import { DOCS_UI_KEYS, installDocsLocale } from "../i18n";

const LOCALES = ["en", "zh-Hans", "zh-Hant", "ja", "ko", "fr", "de", "es", "pt", "ru", "ar"] as const;

/** The locale table's own native labels — mirrors `docs/lagrange.toml`. */
describe("docs chrome strings", () => {
  it("resolves every UI key in every locale (no English fallback leaking through)", async () => {
    for (const locale of LOCALES) {
      await installDocsLocale(locale);
      const { t } = useI18n();
      for (const key of DOCS_UI_KEYS) {
        // A sentinel default: if the table lacked the key, t() would return
        // the sentinel instead of a translation.
        expect(t(key, "§missing§"), `${locale} ${key}`).not.toBe("§missing§");
      }
    }
  });

  // MUT: M-i18n-pasted-locale — eight locales carrying one copied sentence
  // pass the "every key resolves" check above; only a per-locale comparison
  // sees it. The Chinese pair shares script but not spelling (实时 / 即時).
  it("gives each locale its own wording of the live-example notice", async () => {
    const seen = new Map<string, string>();
    for (const locale of LOCALES) {
      await installDocsLocale(locale);
      const text = useI18n().t("lagrange::docs.liveUnavailable", "§missing§");
      expect(seen.has(text), `"${text}" is reused by ${seen.get(text)} and ${locale}`).toBe(false);
      seen.set(text, locale);
    }
    expect(seen.size).toBe(LOCALES.length);
  });
});
