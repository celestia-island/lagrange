//! Site configuration via `lagrange.toml`.

use serde::Deserialize;
use std::path::Path;

/// Top-level configuration read from `lagrange.toml`.
#[derive(Deserialize, Default)]
pub struct Config {
    #[serde(default)]
    pub site: SiteConfig,
    #[serde(default)]
    pub languages: LanguagesConfig,
    /// Comment system wiring. Defaults to "off" — a pure static site with no
    /// comment mount point, preserving pre-existing behaviour.
    #[serde(default)]
    pub comments: CommentsConfig,
    /// Optional BBS projection: when enabled, the `category` frontmatter field
    /// drives a board-style listing page. Off by default.
    #[serde(default)]
    pub bbs: BbsConfig,
    /// Layout configuration (sidebar, header, hero page defaults).
    #[serde(default)]
    pub layout: LayoutConfig,
    /// Theme customisation (colour overrides for code blocks, etc.).
    #[serde(default)]
    pub theme: ThemeConfig,
    /// Legacy live-preview setting (`[live]` in `lagrange.toml`). Nothing
    /// reads it any more — a `hikari tsx` demo is mounted by the docs shell,
    /// not loaded from a preview server — but it stays parsed so an older
    /// site's config keeps loading whole (a rejected key would reset the
    /// entire file to defaults).
    #[serde(default)]
    pub live: LiveConfig,
    /// Page redirects (`[[redirects]]` in `lagrange.toml`), applied in order.
    #[serde(default)]
    pub redirects: Vec<RedirectConfig>,
    /// Dev-server MCP surface configuration (`[mcp]` in `lagrange.toml`),
    /// consumed by `lagrange dev --mcp`.
    #[serde(default)]
    pub mcp: McpConfig,
}

/// Dev-server MCP configuration (`[mcp]` in `lagrange.toml`).
///
/// The MCP surface itself is enabled by the `--mcp` flag on `lagrange dev`
/// (it only exists inside the dev-server lifetime — there is no standalone
/// MCP service). This block configures the write side of that surface.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct McpConfig {
    /// Tree-relative path prefixes the `docs.write` tool may touch, e.g.
    /// `["zh-Hans/agent-notes", "en/agent-notes"]`. A write is in scope when
    /// its normalized tree path equals a prefix or lives under it on a
    /// component boundary.
    ///
    /// Empty (the default) = the whole docs root is writable. That is the
    /// intended single-agent local-dev posture: `lagrange dev --mcp` is
    /// started deliberately by whoever owns the checkout. Sites shared with
    /// other agents should narrow this to the caller's own namespace.
    #[serde(default)]
    pub write_paths: Vec<String>,
}

/// Legacy `[live]` block. See [`Config::live`].
#[derive(Deserialize, Default)]
pub struct LiveConfig {
    /// Unused. Formerly the base URL of a dev server whose pages were shown
    /// in an iframe for `hikari:tsx` fences.
    #[serde(default)]
    pub preview_url: Option<String>,
}

/// One `[[redirects]]` row: a page path that moved.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct RedirectConfig {
    /// Language-relative page path that is no longer served, e.g.
    /// `components/layer1/button.html`.
    pub from: String,
    /// Where it lives now — a language-relative page path, or an absolute
    /// URL for a page that left the site.
    pub to: String,
}

/// Layout behaviour configuration (`[layout]` in `lagrange.toml`).
#[derive(Deserialize, Default)]
pub struct LayoutConfig {
    /// Default layout mode: `sidebar`, `topnav`, or `hero`.
    #[serde(default = "default_layout_mode")]
    pub mode: String,
    /// Override the built-in content width (CSS value, e.g. `"900px"`,
    /// `"80ch"`). Controls the header, hero content, and sidebar content
    /// text measure. When absent, the built-in defaults of 1200 px (hero)
    /// / 820 px (sidebar) are used.
    ///
    /// Note: `content_width` constrains the *outer* box width; use
    /// `content_padding` to directly control the inline gutters instead
    /// of (or alongside) a max-width bound.
    pub content_width: Option<String>,
    /// Override the horizontal (inline) padding of the main content area
    /// and header. Accepts any CSS length expression — fixed (`"2rem"`),
    /// viewport-relative (`"3vw"`), or responsive (`"clamp(16px,3vw,32px)"`).
    /// Only affects `padding-left` / `padding-right`; top and bottom
    /// padding keep their built-in defaults. Works in both sidebar and
    /// hero layout modes.
    pub content_padding: Option<String>,
    /// How the docs sidebar opens by default: `all` (every group expanded —
    /// the behavior every site had before the key existed) or `auto` (only
    /// the chain of groups that holds the current page). Parsed as a plain
    /// string on purpose: an unknown value falls back to `all` with a
    /// warning instead of failing the whole file, which would silently reset
    /// every other setting to its default.
    #[serde(default = "default_sidebar_expand")]
    pub sidebar_expand: String,
}

fn default_layout_mode() -> String {
    "sidebar".to_string()
}

fn default_sidebar_expand() -> String {
    "all".to_string()
}

impl LayoutConfig {
    /// The sidebar policy the docs shell understands, whatever the file
    /// said. Anything but `auto` is `all`, and a typo is said aloud once.
    pub fn sidebar_policy(&self) -> &'static str {
        if self.sidebar_expand == "auto" {
            "auto"
        } else {
            // An EMPTY value is the derived-default shape — nothing in this
            // crate builds `LayoutConfig` programmatically, but it is a
            // published library, and a consumer that does gets the same
            // `all` the serde default picks, said silently: only a value
            // read from a file can be a typo. The guard is load-bearing in
            // the other direction too: a site whose toml has NO `[layout]`
            // table yields "" through the derived default, and the warning
            // would fire on every ordinary build without it.
            if self.sidebar_expand != "all" && !self.sidebar_expand.is_empty() {
                tracing::warn!(
                    "`[layout] sidebar_expand = {:?}` is not `all` or `auto` — using `all`",
                    self.sidebar_expand
                );
            }
            "all"
        }
    }
}

/// Theme colour overrides (`[theme]` in `lagrange.toml`).
#[derive(Deserialize, Default)]
pub struct ThemeConfig {
    /// Primary accent colour (links, active nav, etc.). CSS colour value.
    pub accent: Option<String>,
    /// Page background colour.
    pub bg: Option<String>,
    /// Subtle background (sidebar, code blocks).
    pub bg_subtle: Option<String>,
    /// Foreground / text colour.
    pub fg: Option<String>,
    /// Secondary foreground (muted text).
    pub fg_sec: Option<String>,
    /// Code block background.
    pub code_bg: Option<String>,
    /// Border colour.
    pub border: Option<String>,
}

/// One top-bar menu entry (a `[[site.menu]]` row in lagrange.toml).
#[derive(Deserialize)]
pub struct MenuEntry {
    /// Visible label (rendered verbatim — localization is the site
    /// author's job).
    pub label: String,
    /// Link target, absolute URL or site-relative (rewritten like nav
    /// links: `README.html` → `index.html`, `.md` → `.html`).
    pub href: String,
}

/// Site-wide settings (title, description, custom domain).
#[derive(Deserialize, Default)]
pub struct SiteConfig {
    pub title: Option<String>,
    pub description: Option<String>,
    /// Custom domain for the deployed site. When set, the build writes a
    /// `_site/CNAME` file containing this value so static hosts (GitHub Pages,
    /// Cloudflare Pages, Vercel, …) bind the configured hostname without any
    /// per-pipeline `echo` step.
    pub cname: Option<String>,
    /// Path to a favicon file (relative to src root, e.g. `logo.webp`).
    /// When set, a `<link rel="icon">` is emitted in every page's `<head>`.
    pub favicon: Option<String>,
    /// Path to the site logo (relative to src root, e.g. `logo.webp`).
    /// The hikari webui lane renders it in the admin header's brand slot
    /// (top-left, the avatar's spot on account-bearing surfaces); the
    /// legacy lane ignores it. The file is copied to the output root like
    /// any other non-markdown src-root asset.
    pub logo: Option<String>,
    /// Title template. `{title}` is replaced with the current page title.
    /// Default: `{title}` (page title only). Example: `{title} — My Site`.
    #[serde(default = "default_title_template")]
    pub title_template: String,
    /// Top-bar menu entries (the "top menu"): rendered left-to-right in the
    /// header's center nav on every page. Optional.
    #[serde(default)]
    pub menu: Vec<MenuEntry>,
}

fn default_title_template() -> String {
    "{title}".to_string()
}

/// Language ordering and default selection.
#[derive(Deserialize)]
pub struct LanguagesConfig {
    #[serde(default = "default_lang")]
    pub default: String,
    #[serde(default)]
    pub order: Vec<String>,
}

impl Default for LanguagesConfig {
    fn default() -> Self {
        Self {
            default: "en".to_string(),
            order: Vec::new(),
        }
    }
}

fn default_lang() -> String {
    "en".to_string()
}

// ── comments ──────────────────────────────────────────────────────────────

/// How the comment UI is **delivered** to the page. This is orthogonal to
/// *where the data comes from* ([`CommentSource`]): every delivery variant
/// except `None` renders the same `<lagrange-comments>` component — they only
/// differ in whether the component talks to a live backend or reads a static
/// archive.
///
/// `None` is the default and means "no comment mount point at all" — the page
/// HTML stays exactly as before comments existed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum CommentMode {
    /// No comments. The build injects nothing.
    #[default]
    None,
    /// Read-only archive JSON shipped with the site. No write path. The
    /// component reads `archive_dir/<node_id>.json` instead of calling a
    /// backend.
    StaticJson,
    /// Comments are served by a live backend over the lagrange-comment/v1
    /// protocol. This single variant covers every live source: a self-hosted
    /// `lagrange-server`, a serverless edge function, **or a proxy** that
    /// fronts a third-party store (GitHub Discussions/Issues, Disqus). The
    /// component never knows which — it just talks the protocol at `endpoint`.
    /// The [`CommentsConfig::source`] field tags which source is behind the
    /// proxy (for UI hints only; the component does not branch on it).
    Proxied,
}

/// Where comment data actually lives. The SSG only needs this to label the
/// mount point (`data-source`) and to know whether `endpoint` is required. The
/// actual API translation happens inside the proxy, not here — so adding a new
/// source does not touch the SSG beyond this enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
pub enum CommentSource {
    /// The lagrange-native backend (`lagrange-server` / edge function with a
    /// sqlite/memory/d1 store). Owns its own data.
    #[default]
    #[serde(rename = "native")]
    Native,
    /// GitHub Discussions, accessed through a proxy that implements
    /// lagrange-comment/v1 over the GraphQL Discussions API.
    #[serde(rename = "github-discussions")]
    GitHubDiscussions,
    /// GitHub Issues, accessed through a proxy over the REST Issues API.
    #[serde(rename = "github-issues")]
    GitHubIssues,
    /// Disqus, accessed through a proxy over the Disqus REST API.
    #[serde(rename = "disqus")]
    Disqus,
}

/// Comment configuration block (`[comments]` in `lagrange.toml`).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct CommentsConfig {
    /// Master switch. When `false`, every page omits the mount point even if
    /// `mode` is set. Defaults to `false` (pure static).
    #[serde(default)]
    pub enabled: bool,
    /// Delivery mechanism — what the build injects. See [`CommentMode`].
    ///
    /// **Backwards compatibility:** the legacy `mode` values `disqus`,
    /// `giscus`, `github-issue`, `faas`, and `self-host` are accepted and
    /// rewritten at parse time ([`CommentsConfig::normalize_legacy_mode`]):
    ///   - `faas` / `self-host` → `Proxied` + `source = Native`
    ///   - `giscus` → `Proxied` + `source = GitHubDiscussions`
    ///   - `github-issue` → `Proxied` + `source = GitHubIssues`
    ///   - `disqus` → `Proxied` + `source = Disqus`
    ///   - `static-json` → `StaticJson` (unchanged)
    #[serde(default, with = "legacy_mode_compat")]
    pub mode: CommentMode,
    /// Which data source backs the comments. Ignored for `StaticJson`/`None`.
    /// Defaults to [`CommentSource::Native`].
    ///
    /// **Legacy aliasing:** if `mode` was written as a legacy vendor-embed name
    /// (`giscus` / `github-issue` / `disqus`) and `source` is left at its
    /// default `native`, [`Config::load`] rewrites `source` to match the
    /// legacy mode. An explicit `source = "…"` always wins.
    #[serde(default)]
    pub source: CommentSource,
    /// Base URL of the comment backend (the proxy or native server). Required
    /// for `Proxied`; ignored for `StaticJson`/`None`.
    pub endpoint: Option<String>,
    /// Which auth providers the front-end should expose. Each entry must be one
    /// of `anonymous`, `email`, `github`, `google`, `local`.
    #[serde(default)]
    pub auth: Vec<String>,
    /// Directory (relative to the site root, served alongside the pages) into
    /// which read-only `static-json` archives are written, and which the
    /// component probes for `data-archive`. Defaults to `comments`.
    #[serde(default = "default_archive_dir")]
    pub archive_dir: String,
    // NOTE: the former vendor-specific fields (disqus_shortname,
    // giscus_repo / giscus_repo_id / giscus_category / giscus_category_id)
    // have moved OUT of the SSG config. They now live in the proxy's own
    // config, since the proxy — not the SSG — talks to the vendor. They are
    // kept here as an untyped `#[serde(default)]` bag purely so that legacy
    // lagrange.toml files carrying them still parse instead of erroring.
    #[serde(default)]
    #[allow(dead_code)]
    pub disqus_shortname: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub giscus_repo: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub giscus_repo_id: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub giscus_category: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub giscus_category_id: Option<String>,
}

impl CommentsConfig {
    /// True when a mount point should be emitted at all. Combines the master
    /// switch with whether the chosen delivery actually renders something.
    pub fn is_active(&self) -> bool {
        self.enabled && !matches!(self.mode, CommentMode::None)
    }

    /// The auth providers as a comma-joined string for the `data-auth`
    /// attribute.
    pub fn auth_attr(&self) -> String {
        self.auth.join(",")
    }

    /// The `data-source` attribute value emitted on the mount point. Used by
    /// the proxy to route and by the UI for hints; the runtime component does
    /// not branch on it.
    pub fn source_attr(&self) -> &'static str {
        match self.source {
            CommentSource::Native => "native",
            CommentSource::GitHubDiscussions => "github-discussions",
            CommentSource::GitHubIssues => "github-issues",
            CommentSource::Disqus => "disqus",
        }
    }
}

/// Serde adapter that accepts both the new `CommentMode` values and the legacy
/// vendor-embed mode names, mapping the latter onto `Proxied` (and setting
/// `source` via a post-parse step, since a serde helper can't touch sibling
/// fields — see [`CommentsConfig::normalize_legacy_mode`]).
mod legacy_mode_compat {
    use super::CommentMode;
    use serde::{Deserialize, Deserializer};

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<CommentMode, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "kebab-case")]
        enum Raw {
            None,
            StaticJson,
            Proxied,
            // Legacy vendor-embed names — all map to Proxied.
            Disqus,
            Giscus,
            GithubIssue,
            Faas,
            SelfHost,
        }
        Ok(match Raw::deserialize(d)? {
            Raw::None => CommentMode::None,
            Raw::StaticJson => CommentMode::StaticJson,
            Raw::Proxied
            | Raw::Disqus
            | Raw::Giscus
            | Raw::GithubIssue
            | Raw::Faas
            | Raw::SelfHost => CommentMode::Proxied,
        })
    }
}

fn default_archive_dir() -> String {
    "comments".to_string()
}

// ── bbs ───────────────────────────────────────────────────────────────────

/// BBS projection configuration (`[bbs]` in `lagrange.toml`). When enabled,
/// the `category` frontmatter field drives a board listing page.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct BbsConfig {
    /// Master switch.
    #[serde(default)]
    pub enabled: bool,
    /// Where to emit the board index (relative to each language root).
    #[serde(default = "default_boards_path")]
    pub boards_path: String,
}

fn default_boards_path() -> String {
    "boards".to_string()
}

impl Config {
    /// Load `lagrange.toml` from `src/`. Returns `Default` if the file
    /// does not exist or cannot be parsed.
    ///
    /// After deserialising, the legacy comment-mode names (`giscus` / `disqus`
    /// / `github-issue` / `faas` / `self-host`) — which the serde adapter folds
    /// onto `Proxied` — are reconciled: if `source` was left at its default
    /// `native`, it is rewritten to the source the legacy mode implied. An
    /// explicit `source = "…"` always wins.
    pub fn load(src: &Path) -> Self {
        let path = src.join("lagrange.toml");
        let raw = match std::fs::read_to_string(&path) {
            Ok(c) => c,
            Err(_) => return Self::default(),
        };
        let mut cfg: Self = toml::from_str(&raw).unwrap_or_default();
        cfg.normalize_comments_from_raw(&raw);
        cfg
    }

    /// If `[comments].source` is still the default `native` but the TOML used a
    /// legacy `mode` vendor name, rewrite `source` to match. A user-supplied
    /// `source` (non-default) is always preserved.
    fn normalize_comments_from_raw(&mut self, raw_toml: &str) {
        if self.comments.source != CommentSource::Native {
            return; // explicit source wins
        }
        // Peek at the raw mode string to recover which legacy name was used.
        // toml-rust gives us the table; we read the scalar cheaply.
        let Ok(table) = toml::from_str::<toml::Value>(raw_toml) else {
            return;
        };
        let Some(mode_str) = table
            .get("comments")
            .and_then(|c| c.as_table())
            .and_then(|t| t.get("mode"))
            .and_then(|m| m.as_str())
        else {
            return;
        };
        self.comments.source = match mode_str {
            "giscus" => CommentSource::GitHubDiscussions,
            "github-issue" => CommentSource::GitHubIssues,
            "disqus" => CommentSource::Disqus,
            _ => CommentSource::Native, // faas / self-host / proxied / none / static-json → native
        };
    }

    /// Return the ordered language list. If `languages.order` is empty,
    /// falls back to alphabetical sorting of the provided directory names.
    ///
    /// Both directions of a mismatch are LOUD: a directory that exists but is
    /// absent from `order` (and a configured code with no directory) is
    /// dropped from the build, and that used to happen silently — the reason
    /// this repo's own docs listed `zhs`/`zht` while the directories were
    /// `zh-Hans`/`zh-Hant` and two translations vanished from every build
    /// without a single warning (review round 2, S3).
    pub fn ordered_langs(&self, available: &[String]) -> Vec<String> {
        let (ordered, dropped, missing) = self.plan_langs(available);
        for lang in dropped {
            tracing::warn!(
                "language directory `{lang}` is not in `[languages] order` — it will NOT be built"
            );
        }
        for lang in missing {
            tracing::warn!(
                "`[languages] order` lists `{lang}` but no such directory exists — ignored"
            );
        }
        ordered
    }

    /// The pure half of [`Config::ordered_langs`]: the ordered list plus the
    /// two mismatch sets the caller warns about.
    ///
    /// Split out so the mismatches are TESTABLE — the warning alone could be
    /// deleted by any refactor with every config test still green, which is
    /// exactly the silent-drop hole this replaced (review round 3, C-S3).
    pub fn plan_langs(&self, available: &[String]) -> (Vec<String>, Vec<String>, Vec<String>) {
        if self.languages.order.is_empty() {
            let mut sorted = available.to_vec();
            sorted.sort();
            return (sorted, Vec::new(), Vec::new());
        }
        let dropped: Vec<String> = available
            .iter()
            .filter(|l| !self.languages.order.contains(l))
            .cloned()
            .collect();
        let missing: Vec<String> = self
            .languages
            .order
            .iter()
            .filter(|l| !available.contains(l))
            .cloned()
            .collect();
        // Use config order, but only include languages that actually exist.
        let ordered = self
            .languages
            .order
            .iter()
            .filter(|l| available.contains(l))
            .cloned()
            .collect();
        (ordered, dropped, missing)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Review round 2 (S3): an existing directory missing from `order` used
    /// to be dropped without a word. The list still drops it (that IS the
    /// contract), but the test pins which languages survive so a silent
    /// naming drift like `zhs` vs `zh-Hans` cannot change the build again
    /// unnoticed — the warn beside it is the loud half.
    #[test]
    fn ordered_langs_drops_unlisted_directories_and_keeps_the_declared_order() {
        let mut cfg = Config::default();
        // Deliberately NON-alphabetical: with a sorted fixture an
        // "alphabetise instead of honouring order" mutant passed every
        // assertion (review round 4, B-S3-2).
        cfg.languages.order = vec!["zh-Hant".to_string(), "en".to_string(), "ja".to_string()];
        let available = vec![
            "zhs".to_string(),
            "zh-Hans".to_string(),
            "zh-Hant".to_string(),
            "en".to_string(),
            "zht".to_string(),
        ];
        let (ordered, dropped, missing) = cfg.plan_langs(&available);
        assert_eq!(
            ordered,
            vec!["zh-Hant".to_string(), "en".to_string()],
            "declared order wins (alphabetical would give [en, zh-Hant])"
        );
        // Both mismatch sets are what the warnings report — pin them so the
        // loud half cannot be refactored away silently.
        assert_eq!(
            dropped,
            vec!["zhs".to_string(), "zh-Hans".to_string(), "zht".to_string()]
        );
        assert_eq!(missing, vec!["ja".to_string()]);
        assert_eq!(cfg.ordered_langs(&available), ordered);
    }

    #[test]
    fn defaults_to_pure_static() {
        let cfg = Config::default();
        assert!(!cfg.comments.enabled);
        assert_eq!(cfg.comments.mode, CommentMode::None);
        assert!(!cfg.comments.is_active());
        assert!(!cfg.bbs.enabled);
    }

    #[test]
    fn parses_comments_proxied_native() {
        let toml = r#"
[comments]
enabled = true
mode = "proxied"
source = "native"
endpoint = "https://c.example.workers.dev"
auth = ["anonymous", "github"]
"#;
        let cfg: Config = toml::from_str(toml).unwrap();
        assert!(cfg.comments.is_active());
        assert_eq!(cfg.comments.mode, CommentMode::Proxied);
        assert_eq!(cfg.comments.source, CommentSource::Native);
        assert_eq!(cfg.comments.source_attr(), "native");
        assert_eq!(
            cfg.comments.endpoint.as_deref(),
            Some("https://c.example.workers.dev")
        );
        assert_eq!(cfg.comments.auth, vec!["anonymous", "github"]);
        assert_eq!(cfg.comments.auth_attr(), "anonymous,github");
    }

    #[test]
    fn parses_comments_proxied_github_discussions() {
        let toml = r#"
[comments]
enabled = true
mode = "proxied"
source = "github-discussions"
endpoint = "https://proxy.example.workers.dev"
"#;
        let cfg: Config = toml::from_str(toml).unwrap();
        assert_eq!(cfg.comments.mode, CommentMode::Proxied);
        assert_eq!(cfg.comments.source, CommentSource::GitHubDiscussions);
        assert_eq!(cfg.comments.source_attr(), "github-discussions");
    }

    #[test]
    fn legacy_mode_faas_maps_to_proxied_native() {
        // Legacy `mode = "faas"` → Proxied + Native (via Config::load).
        let toml = r#"
[comments]
enabled = true
mode = "faas"
endpoint = "https://c.example.workers.dev"
"#;
        // Use a temp dir so Config::load runs the normalisation.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("lagrange.toml"), toml).unwrap();
        let cfg = Config::load(dir.path());
        assert_eq!(cfg.comments.mode, CommentMode::Proxied);
        assert_eq!(cfg.comments.source, CommentSource::Native);
    }

    #[test]
    fn legacy_mode_giscus_maps_to_proxied_github_discussions() {
        let toml = r#"
[comments]
enabled = true
mode = "giscus"
endpoint = "https://proxy.example.workers.dev"
giscus_repo = "owner/repo"
giscus_repo_id = "R_kgDOtest"
"#;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("lagrange.toml"), toml).unwrap();
        let cfg = Config::load(dir.path());
        assert_eq!(cfg.comments.mode, CommentMode::Proxied);
        assert_eq!(cfg.comments.source, CommentSource::GitHubDiscussions);
        // Legacy vendor fields still parse (kept as dead_code for compat).
        assert_eq!(cfg.comments.giscus_repo.as_deref(), Some("owner/repo"));
    }

    #[test]
    fn legacy_mode_disqus_maps_to_proxied_disqus() {
        let toml = r#"
[comments]
enabled = true
mode = "disqus"
endpoint = "https://proxy.example.workers.dev"
disqus_shortname = "mysite"
"#;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("lagrange.toml"), toml).unwrap();
        let cfg = Config::load(dir.path());
        assert_eq!(cfg.comments.mode, CommentMode::Proxied);
        assert_eq!(cfg.comments.source, CommentSource::Disqus);
    }

    #[test]
    fn explicit_source_wins_over_legacy_mode() {
        // mode = "giscus" but source = "disqus" explicitly → source stays Disqus.
        let toml = r#"
[comments]
enabled = true
mode = "giscus"
source = "disqus"
endpoint = "https://proxy.example.workers.dev"
"#;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("lagrange.toml"), toml).unwrap();
        let cfg = Config::load(dir.path());
        assert_eq!(cfg.comments.source, CommentSource::Disqus);
    }

    #[test]
    fn parses_comments_static_json() {
        let toml = r#"
[comments]
enabled = true
mode = "static-json"
archive_dir = "comments"
"#;
        let cfg: Config = toml::from_str(toml).unwrap();
        assert_eq!(cfg.comments.mode, CommentMode::StaticJson);
        assert_eq!(cfg.comments.archive_dir, "comments");
    }

    #[test]
    fn sidebar_expand_defaults_to_all_and_accepts_auto() {
        // Absent key = the behavior every site had before it existed.
        let cfg: Config = toml::from_str("[site]\ntitle = \"T\"\n").unwrap();
        assert_eq!(cfg.layout.sidebar_policy(), "all");

        let cfg: Config = toml::from_str("[layout]\nsidebar_expand = \"auto\"\n").unwrap();
        assert_eq!(cfg.layout.sidebar_policy(), "auto");

        let cfg: Config = toml::from_str("[layout]\nsidebar_expand = \"all\"\n").unwrap();
        assert_eq!(cfg.layout.sidebar_policy(), "all");

        // A typo must not take the rest of the file down with it.
        let cfg: Config =
            toml::from_str("[site]\ntitle = \"Kept\"\n[layout]\nsidebar_expand = \"some\"\n")
                .unwrap();
        assert_eq!(cfg.site.title.as_deref(), Some("Kept"));
        assert_eq!(cfg.layout.sidebar_policy(), "all");

        // An empty value arrives BOTH ways: as the derived-default shape
        // (nothing in this crate builds one programmatically, but library
        // consumers can) and from a toml that spells it. A blank value and a
        // near-miss fall back the same way. (Silence is not assertable here
        // — a tracing warning changes no return value; the `is_empty` guard
        // beside the warn is what keeps the empty cases quiet.)
        for value in ["", " ", "Autoo"] {
            let cfg: Config = toml::from_str(&format!(
                "[site]\ntitle = \"T\"\n[layout]\nsidebar_expand = \"{value}\"\n"
            ))
            .unwrap();
            assert_eq!(cfg.layout.sidebar_policy(), "all", "value {value:?}");
        }
        let cfg = LayoutConfig::default();
        assert_eq!(cfg.sidebar_policy(), "all");
    }

    #[test]
    fn parses_redirects_in_order() {
        let toml = r#"
[[redirects]]
from = "components/layer1/button.html"
to = "components/button.html"

[[redirects]]
from = "old/intro.md"
to = "https://example.com/moved"
"#;
        let cfg: Config = toml::from_str(toml).unwrap();
        assert_eq!(
            cfg.redirects,
            vec![
                RedirectConfig {
                    from: "components/layer1/button.html".to_string(),
                    to: "components/button.html".to_string(),
                },
                RedirectConfig {
                    from: "old/intro.md".to_string(),
                    to: "https://example.com/moved".to_string(),
                },
            ]
        );
    }

    /// A redirect row is only useful with both ends. A half-written one must
    /// be a configuration error, not a silently ignored entry.
    #[test]
    fn a_redirect_row_needs_both_ends() {
        assert!(toml::from_str::<Config>("[[redirects]]\nfrom = \"a.html\"\n").is_err());
        assert!(toml::from_str::<Config>("[[redirects]]\nto = \"a.html\"\n").is_err());
        // Sites without the table keep parsing, with none.
        let cfg: Config = toml::from_str("[site]\ntitle = \"T\"\n").unwrap();
        assert!(cfg.redirects.is_empty());
    }

    #[test]
    fn a_legacy_live_block_still_parses() {
        // `[live] preview_url` predates the two-language demo card. Nothing
        // reads it, but rejecting it would reset the whole file to defaults.
        let cfg: Config =
            toml::from_str("[site]\ntitle = \"T\"\n[live]\npreview_url = \"http://x:5173/demo\"\n")
                .unwrap();
        assert_eq!(cfg.site.title.as_deref(), Some("T"));
        assert_eq!(cfg.live.preview_url.as_deref(), Some("http://x:5173/demo"));
    }

    #[test]
    fn parses_bbs_enabled() {
        let toml = r#"
[bbs]
enabled = true
boards_path = "forums"
"#;
        let cfg: Config = toml::from_str(toml).unwrap();
        assert!(cfg.bbs.enabled);
        assert_eq!(cfg.bbs.boards_path, "forums");
    }

    #[test]
    fn enabled_none_is_inactive() {
        let toml = r#"
[comments]
enabled = true
mode = "none"
"#;
        let cfg: Config = toml::from_str(toml).unwrap();
        // Even with enabled=true, mode=none means no mount point.
        assert!(!cfg.comments.is_active());
    }

    #[test]
    fn legacy_config_without_comments_still_loads() {
        // A pre-existing lagrange.toml with only [site]/[languages] must
        // continue to parse and default comments+bbs to off.
        let toml = r#"
[site]
title = "Old"
[languages]
default = "en"
"#;
        let cfg: Config = toml::from_str(toml).unwrap();
        assert_eq!(cfg.site.title.as_deref(), Some("Old"));
        assert!(!cfg.comments.is_active());
        assert!(!cfg.bbs.enabled);
        // …and the MCP block defaults to a fully writable docs root.
        assert!(cfg.mcp.write_paths.is_empty());
    }

    #[test]
    fn parses_mcp_write_paths() {
        let toml = r#"
[mcp]
write_paths = ["zh-Hans/agent-notes", "en/agent-notes"]
"#;
        let cfg: Config = toml::from_str(toml).unwrap();
        assert_eq!(
            cfg.mcp.write_paths,
            vec![
                "zh-Hans/agent-notes".to_string(),
                "en/agent-notes".to_string()
            ]
        );
    }
}
