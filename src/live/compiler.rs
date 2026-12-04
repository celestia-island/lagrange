//! The Rust toolchain side of the live demos: the generated workspace, the
//! dependencies it is built against and the compiler calls [`super::compile`]
//! orchestrates.
//!
//! Every unique Rust body becomes ONE `[[bin]]` of a throwaway workspace. The
//! program is the fixed wrapper below around the verbatim fence body — a block
//! expression whose last expression must be the `rsx!` root:
//!
//! ```text
//! use hikari_components::*;
//! use hikari_components::prelude::*;
//!
//! fn main() {
//!     let vnode: VNode = {
//!         <the fence body>
//!     };
//!     print!("{}", vnode.render_to_html());
//! }
//! ```
//!
//! Nothing is inferred about a body that does not fit: there is no implicit
//! `rsx!` around a bare element and no injected `use`. A body that is not a
//! valid block tail fails to compile and is reported as that example's error.
//!
//! The dependencies come from `LAGRANGE_LIVE_DEPS` when it is set (a TOML file
//! whose `[dependencies]` table is used as-is) and otherwise mirror the version
//! requirements lagrange itself is built with — read from its manifest, never
//! re-typed here, so the examples cannot drift onto a release the engine no
//! longer compiles against.
//!
//! The toolchain itself sits behind [`DemoCompiler`] so the pipeline is tested
//! against a fake; [`CargoCompiler`] is the real one.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Deserialize;

use super::{bin_name, RustExample};

// ── settings ──────────────────────────────────────────────────────────────

/// How long one example may run before it counts as failed. Examples are
/// declarative — they render a tree and exit — so this only ever fires on an
/// accidental infinite loop, which would otherwise wedge the build with no
/// message at all.
pub const DEFAULT_RUN_TIMEOUT: Duration = Duration::from_secs(60);

/// Where the examples' dependencies come from.
#[derive(Debug, Clone)]
pub enum LiveDeps {
    /// The four tairitsu / hikari crates at the version requirements of
    /// lagrange's own `Cargo.toml`.
    Mirror,
    /// `LAGRANGE_LIVE_DEPS`: a TOML file whose `[dependencies]` table is
    /// used verbatim (a path dependency resolves against the file's own
    /// directory).
    File(PathBuf),
}

/// Everything the pipeline reads from the environment. Parsed once per build
/// by [`LiveSettings::from_env`] and passed down from there, so tests set the
/// fields directly instead of mutating process-wide variables.
#[derive(Debug, Clone)]
pub struct LiveSettings {
    /// `LAGRANGE_LIVE_STRICT`: a failed example fails the build.
    pub strict: bool,
    pub deps: LiveDeps,
    /// `LAGRANGE_LIVE_CACHE_DIR`: a directory to keep the example build's
    /// compiled dependencies in across builds. Unset, everything lives in a
    /// temp dir and is deleted when the build ends.
    pub cache_dir: Option<PathBuf>,
    pub run_timeout: Duration,
}

impl LiveSettings {
    pub fn from_env() -> Self {
        Self {
            strict: flag_is_on("LAGRANGE_LIVE_STRICT"),
            deps: match std::env::var_os("LAGRANGE_LIVE_DEPS") {
                Some(path) => LiveDeps::File(PathBuf::from(path)),
                None => LiveDeps::Mirror,
            },
            cache_dir: std::env::var_os("LAGRANGE_LIVE_CACHE_DIR").map(PathBuf::from),
            run_timeout: DEFAULT_RUN_TIMEOUT,
        }
    }

    /// The default posture, with strict mode chosen by the caller. No
    /// environment is read.
    pub fn for_tests(strict: bool) -> Self {
        Self {
            strict,
            deps: LiveDeps::Mirror,
            cache_dir: None,
            run_timeout: DEFAULT_RUN_TIMEOUT,
        }
    }
}

/// A boolean environment switch: set, and not one of the explicit "off"
/// spellings. An unset variable and `=0` both mean off. Shared with the
/// webui lane's `LAGRANGE_WEBUI_STRICT`, so every `LAGRANGE_*` switch reads
/// the same way.
pub(crate) fn flag_is_on(name: &str) -> bool {
    std::env::var(name)
        .map(|value| flag_value_is_on(&value))
        .unwrap_or(false)
}

/// The judgement half of [`flag_is_on`], over a value already read: every
/// explicit "off" spelling is off, everything else is on. Split out so the
/// spelling table has a test that needs no process-wide variable.
fn flag_value_is_on(value: &str) -> bool {
    !matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "" | "0" | "false"
    )
}

// ── the generated program and workspace ───────────────────────────────────

/// The lines in front of the fence body. The body's first line is therefore
/// line 6 of the generated file — the offset a compiler diagnostic refers to.
const WRAPPER_HEAD: &str = concat!(
    "use hikari_components::*;\n",
    "use hikari_components::prelude::*;\n",
    "\n",
    "fn main() {\n",
    "    let vnode: VNode = {\n",
);
const WRAPPER_TAIL: &str = concat!(
    "    };\n",
    "    print!(\"{}\", vnode.render_to_html());\n",
    "}\n",
);

/// The complete program for one fence body: the fixed wrapper around the body
/// exactly as the fence gave it.
///
/// The newline between them is not cosmetic: a fence body is `trim_end()`ed,
/// so without it a body ending in a line comment would swallow the closing
/// brace into the comment.
pub fn program_source(body: &str) -> String {
    format!("{WRAPPER_HEAD}{body}\n{WRAPPER_TAIL}")
}

/// The crates whose version requirements the default dependency block mirrors
/// from lagrange's own manifest.
pub const MIRRORED_CRATES: [&str; 4] = [
    "hikari-components",
    "tairitsu-vdom",
    "tairitsu-hooks",
    "tairitsu-macros",
];

/// lagrange's own manifest, as compiled into the binary.
const OWN_MANIFEST: &str = include_str!("../../Cargo.toml");

/// The `[dependencies]` table the example workspace is built with.
pub fn dependency_table(deps: &LiveDeps) -> Result<toml::Table, String> {
    match deps {
        LiveDeps::Mirror => mirrored_dependencies_of(OWN_MANIFEST),
        LiveDeps::File(path) => file_dependencies(path),
    }
}

/// The four mirrored crates' version requirements as `manifest` declares
/// them — a bare requirement (`"0.6"`) or a spec table's `version` key.
fn mirrored_dependencies_of(manifest: &str) -> Result<toml::Table, String> {
    let manifest: toml::Value = toml::from_str(manifest)
        .map_err(|err| format!("lagrange's Cargo.toml is not valid TOML: {err}"))?;
    let own = manifest
        .get("dependencies")
        .and_then(toml::Value::as_table)
        .ok_or("lagrange's Cargo.toml has no [dependencies] table")?;
    let mut out = toml::Table::new();
    for name in MIRRORED_CRATES {
        let requirement = match own.get(name) {
            Some(toml::Value::String(requirement)) => requirement.clone(),
            Some(toml::Value::Table(spec)) => spec
                .get("version")
                .and_then(toml::Value::as_str)
                .ok_or_else(|| format!("`{name}` declares no version requirement"))?
                .to_string(),
            _ => {
                return Err(format!(
                    "`{name}` is no longer a dependency of lagrange — update live::MIRRORED_CRATES"
                ));
            }
        };
        out.insert(name.to_string(), toml::Value::String(requirement));
    }
    Ok(out)
}

/// The file's `[dependencies]` table, with every path dependency made
/// absolute. The table is spliced into a workspace in a different directory,
/// where a relative path would silently mean somewhere else; resolving it
/// here keeps `path = "../packages/components"` meaning what it says —
/// relative to the file that declares it.
fn file_dependencies(path: &Path) -> Result<toml::Table, String> {
    let raw = std::fs::read_to_string(path).map_err(|err| format!("{}: {err}", path.display()))?;
    let value: toml::Value = toml::from_str(&raw)
        .map_err(|err| format!("{} is not valid TOML: {err}", path.display()))?;
    let mut deps = value
        .get("dependencies")
        .and_then(toml::Value::as_table)
        .cloned()
        .ok_or_else(|| format!("{} has no [dependencies] table", path.display()))?;
    let base = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let base = std::fs::canonicalize(base).map_err(|err| format!("{}: {err}", base.display()))?;
    for spec in deps.iter_mut().map(|(_, spec)| spec) {
        let toml::Value::Table(spec) = spec else {
            continue;
        };
        let Some(declared) = spec.get("path").and_then(toml::Value::as_str) else {
            continue;
        };
        let declared = Path::new(declared);
        if !declared.is_absolute() {
            let resolved = lexical_normalize(&base.join(declared));
            spec.insert(
                "path".to_string(),
                toml::Value::String(resolved.display().to_string()),
            );
        }
    }
    Ok(deps)
}

/// `a/./b/../c` → `a/c`, without touching the file system (the target need
/// not exist yet; the compiler reports a missing one).
fn lexical_normalize(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                // `/..` is `/`; a leading `..`, or one after another, stays —
                // there is nothing above it to remove.
                Some(Component::RootDir) | None if path.is_absolute() => {}
                _ => out.push(".."),
            },
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[derive(Debug)]
/// The throwaway workspace the examples are built in.
///
/// Without a cache dir it is a fresh directory under the temp directory,
/// removed when this value drops — nothing of it reaches the site output.
/// With `LAGRANGE_LIVE_CACHE_DIR` the sources live under the cache (rewritten
/// from scratch on every build, at the same path so cargo's fingerprints for
/// the dependencies stay valid) and only `target/` is kept.
pub struct Workspace {
    root: PathBuf,
    target_dir: PathBuf,
    remove_root_on_drop: bool,
}

impl Workspace {
    /// Write one source file per example and the workspace manifest.
    pub fn write(
        examples: &[RustExample],
        deps: &toml::Table,
        cache_dir: Option<&Path>,
    ) -> Result<Self, String> {
        let (root, target_dir, remove_root_on_drop) = match cache_dir {
            Some(cache) => {
                // The workspace directory is removed and recreated below;
                // a filesystem root is never a cache.
                if cache.parent().is_none() {
                    return Err(format!(
                        "LAGRANGE_LIVE_CACHE_DIR must be a directory, not a filesystem root: {}",
                        cache.display()
                    ));
                }
                (cache.join("workspace"), cache.join("target"), false)
            }
            None => {
                let root = scratch_dir()?;
                let target_dir = root.join("target");
                (root, target_dir, true)
            }
        };
        // A rebuild starts from a clean source tree: examples that are gone
        // must not linger as `[[bin]]`s nobody declared any more.
        if root.exists() {
            std::fs::remove_dir_all(&root)
                .map_err(|err| format!("clean {}: {err}", root.display()))?;
        }
        std::fs::create_dir_all(root.join("src"))
            .map_err(|err| format!("create {}: {err}", root.join("src").display()))?;
        for example in examples {
            let file = root
                .join("src")
                .join(format!("{}.rs", bin_name(&example.source)));
            std::fs::write(&file, program_source(&example.source))
                .map_err(|err| format!("write {}: {err}", file.display()))?;
        }
        std::fs::write(root.join("Cargo.toml"), workspace_manifest(examples, deps)?)
            .map_err(|err| format!("write {}: {err}", root.join("Cargo.toml").display()))?;
        Ok(Self {
            root,
            target_dir,
            remove_root_on_drop,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn target_dir(&self) -> &Path {
        &self.target_dir
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        // The scratch holds the sources AND the build output; both go.
        if self.remove_root_on_drop {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }
}

/// A unique, freshly created directory under the temp directory.
fn scratch_dir() -> Result<PathBuf, String> {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    for _ in 0..16 {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|since| since.as_nanos())
            .unwrap_or_default();
        let serial = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "lagrange-live-{}-{nanos:x}-{serial:x}",
            std::process::id()
        ));
        // create_dir, not create_dir_all: an existing directory is a
        // collision to retry, never a stale workspace to build in.
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("create {}: {err}", dir.display())),
        }
    }
    Err("cannot create a fresh directory for the live demo workspace".to_string())
}

/// The workspace `Cargo.toml`: a standalone package with one `[[bin]]` per
/// example and the dependency table.
fn workspace_manifest(examples: &[RustExample], deps: &toml::Table) -> Result<String, String> {
    let string = |value: &str| toml::Value::String(value.to_string());
    let mut package = toml::Table::new();
    package.insert("name".to_string(), string("lagrange-live-demos"));
    package.insert("version".to_string(), string("0.0.0"));
    package.insert("edition".to_string(), string("2021"));
    package.insert("publish".to_string(), toml::Value::Boolean(false));

    // Standalone: without this table cargo would adopt the scratch crate into
    // whichever workspace sits above it.
    let mut workspace = toml::Table::new();
    workspace.insert("resolver".to_string(), string("2"));

    // An example is linked, run once for its HTML and thrown away: debug
    // info and incremental caches would only cost disk and link time.
    let mut dev = toml::Table::new();
    dev.insert("debug".to_string(), toml::Value::Integer(0));
    dev.insert("incremental".to_string(), toml::Value::Boolean(false));
    let mut profile = toml::Table::new();
    profile.insert("dev".to_string(), toml::Value::Table(dev));

    let bins: Vec<toml::Value> = examples
        .iter()
        .map(|example| {
            let name = bin_name(&example.source);
            let mut bin = toml::Table::new();
            bin.insert("name".to_string(), string(&name));
            bin.insert("path".to_string(), string(&format!("src/{name}.rs")));
            toml::Value::Table(bin)
        })
        .collect();

    let mut manifest = toml::Table::new();
    manifest.insert("package".to_string(), toml::Value::Table(package));
    manifest.insert("workspace".to_string(), toml::Value::Table(workspace));
    manifest.insert("bin".to_string(), toml::Value::Array(bins));
    manifest.insert("dependencies".to_string(), toml::Value::Table(deps.clone()));
    manifest.insert("profile".to_string(), toml::Value::Table(profile));
    toml::to_string(&toml::Value::Table(manifest))
        .map_err(|err| format!("serialize the workspace manifest: {err}"))
}

// ── the toolchain ─────────────────────────────────────────────────────────

/// Why a build did not produce binaries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuildError {
    /// The compiler could not be run at all — no cargo on this host (a WASI
    /// module cannot spawn processes), or it could not be started. Retrying
    /// one binary at a time cannot help.
    Unavailable(String),
    /// The compiler ran and reported failure. The string is its own output.
    Failed(String),
}

impl std::fmt::Display for BuildError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable(reason) => write!(f, "the Rust compiler is unavailable: {reason}"),
            Self::Failed(detail) => write!(f, "{detail}"),
        }
    }
}

/// What [`super::compile`] needs from a Rust toolchain.
///
/// The real implementation is [`CargoCompiler`]; the pipeline's tests supply
/// a fake, so isolation, strict mode and the failure reports are exercised
/// without compiling anything.
pub trait DemoCompiler {
    /// Build the workspace's binaries `bins` in one pass. The map holds the
    /// executable of every binary that was built; a requested binary missing
    /// from a successful map did not build.
    fn build(&self, bins: &[&str]) -> Result<BTreeMap<String, PathBuf>, BuildError>;

    /// Build ONE binary — the isolation retry after [`Self::build`] failed as
    /// a whole — and return its executable.
    fn build_one(&self, bin: &str) -> Result<PathBuf, BuildError>;

    /// Run one built example and return what it printed (its snapshot HTML).
    /// `Err` is the program's own words: its stderr, its exit status, or the
    /// fact that it did not finish in time.
    fn run(&self, executable: &Path) -> Result<String, String>;
}

/// cargo, driven in the generated workspace.
pub struct CargoCompiler<'a> {
    workspace: &'a Workspace,
    run_timeout: Duration,
}

impl<'a> CargoCompiler<'a> {
    pub fn new(workspace: &'a Workspace, settings: &LiveSettings) -> Self {
        Self {
            workspace,
            run_timeout: settings.run_timeout,
        }
    }

    /// A cargo command for the workspace.
    ///
    /// Its working directory is the workspace, so a repository's own
    /// `.cargo/config.toml` (cross-compile targets, rustflags meant for
    /// another output) does not reach a build that must run on this host;
    /// `$CARGO_HOME`'s config — registries, mirrors, proxies — still does.
    /// The target directory is always the workspace's own: the outer build's
    /// `CARGO_TARGET_DIR`, if any, must never collect example artifacts. A
    /// rustc wrapper is unset because a WASI toolchain's wrapper must not be
    /// handed a host build.
    fn cargo(&self) -> Command {
        let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
        let mut command = Command::new(cargo);
        command
            .current_dir(self.workspace.root())
            .env("CARGO_TARGET_DIR", self.workspace.target_dir())
            .env("RUSTC_WRAPPER", "")
            .env("CARGO_BUILD_RUSTC_WRAPPER", "")
            .env("CARGO_TERM_COLOR", "never")
            .stdin(Stdio::null());
        command
    }

    /// Run a cargo build and sort its output into built executables and the
    /// rendered error diagnostics.
    fn cargo_build(
        &self,
        arguments: &[&str],
        bins: &[&str],
    ) -> Result<BTreeMap<String, PathBuf>, BuildError> {
        let mut command = self.cargo();
        command
            .args(["build", "--quiet", "--message-format=json"])
            .args(arguments);
        let output = command.output().map_err(|err| {
            BuildError::Unavailable(format!(
                "cannot run `{}`: {err}",
                command.get_program().to_string_lossy()
            ))
        })?;
        let (executables, errors) = read_cargo_events(&output.stdout, bins);
        if output.status.success() {
            return Ok(executables);
        }
        let detail = if errors.is_empty() {
            // A resolution or download failure is cargo's own message, never
            // a rustc diagnostic.
            tail(&String::from_utf8_lossy(&output.stderr))
        } else {
            errors.join("\n")
        };
        Err(BuildError::Failed(detail))
    }
}

impl DemoCompiler for CargoCompiler<'_> {
    fn build(&self, bins: &[&str]) -> Result<BTreeMap<String, PathBuf>, BuildError> {
        // No `--bin` filter: the package holds exactly these binaries.
        self.cargo_build(&[], bins)
    }

    fn build_one(&self, bin: &str) -> Result<PathBuf, BuildError> {
        let mut built = self.cargo_build(&["--bin", bin], std::slice::from_ref(&bin))?;
        built.remove(bin).ok_or_else(|| {
            BuildError::Failed(format!(
                "the compiler reported success but built no `{bin}` binary"
            ))
        })
    }

    fn run(&self, executable: &Path) -> Result<String, String> {
        let output = run_with_timeout(executable, self.run_timeout)?;
        if output.status.success() {
            return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
        }
        let stderr = tail(&String::from_utf8_lossy(&output.stderr));
        if stderr.is_empty() {
            Err(format!("exited with {}", output.status))
        } else {
            Err(format!("exited with {}:\n{stderr}", output.status))
        }
    }
}

/// One line of cargo's `--message-format=json` output.
#[derive(Deserialize)]
struct CargoEvent {
    reason: String,
    #[serde(default)]
    target: Option<CargoTarget>,
    #[serde(default)]
    executable: Option<String>,
    #[serde(default)]
    message: Option<CargoDiagnostic>,
}

#[derive(Deserialize)]
struct CargoTarget {
    name: String,
}

#[derive(Deserialize)]
struct CargoDiagnostic {
    #[serde(default)]
    level: String,
    #[serde(default)]
    rendered: Option<String>,
}

/// Split cargo's JSON stream into the executables of `bins` that were built
/// and the rendered text of every error diagnostic, in order.
fn read_cargo_events(stdout: &[u8], bins: &[&str]) -> (BTreeMap<String, PathBuf>, Vec<String>) {
    let mut executables = BTreeMap::new();
    let mut errors = Vec::new();
    for line in stdout.split(|byte| *byte == b'\n') {
        // Progress and other non-JSON lines are not part of the contract.
        let Ok(event) = serde_json::from_slice::<CargoEvent>(line) else {
            continue;
        };
        match event.reason.as_str() {
            "compiler-artifact" => {
                if let (Some(target), Some(executable)) = (event.target, event.executable) {
                    if bins.contains(&target.name.as_str()) {
                        executables.insert(target.name, PathBuf::from(executable));
                    }
                }
            }
            "compiler-message" => {
                // Warnings are not failures; only rendered errors count.
                if let Some(message) = event.message {
                    if message.level == "error" {
                        if let Some(rendered) = message.rendered {
                            if !rendered.trim().is_empty() {
                                errors.push(rendered);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    (executables, errors)
}

/// The last `MAX` characters of `text`, cut on a character boundary — a
/// long compiler log is useful at its end, and a byte-slice cut panics on a
/// multi-byte character that straddles it.
fn tail(text: &str) -> String {
    const MAX: usize = 2000;
    let trimmed = text.trim();
    if trimmed.chars().count() <= MAX {
        return trimmed.to_string();
    }
    let start = trimmed
        .char_indices()
        .rev()
        .nth(MAX - 1)
        .map_or(0, |(at, _)| at);
    format!("…{}", &trimmed[start..])
}

/// Read a child's pipe to its end on its own thread, so the child never
/// blocks on a full pipe while the parent is only polling for its exit.
fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut bytes);
        }
        bytes
    })
}

/// Run a program to completion with a time limit, capturing both of its
/// pipes. The pipes are drained while the program runs — a chatty example
/// must not block on a full pipe and then time out for it.
fn run_with_timeout(executable: &Path, timeout: Duration) -> Result<Output, String> {
    let mut child = Command::new(executable)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("cannot run {}: {err}", executable.display()))?;
    let readers = [drain(child.stdout.take()), drain(child.stderr.take())];

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => {}
            Err(err) => break Err(format!("cannot wait for {}: {err}", executable.display())),
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            break Err(format!(
                "did not finish within {}s and was killed",
                timeout.as_secs()
            ));
        }
        thread::sleep(Duration::from_millis(20));
    };
    let mut pipes = readers
        .into_iter()
        .map(|reader| reader.join().unwrap_or_default());
    let stdout = pipes.next().unwrap_or_default();
    let stderr = pipes.next().unwrap_or_default();
    status.map(|status| Output {
        status,
        stdout,
        stderr,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // MUT:flag-off-spelling — the table `LAGRANGE_WEBUI_STRICT` and
    // `LAGRANGE_LIVE_STRICT` both stand on. Dropping "0" from it makes
    // `LAGRANGE_WEBUI_STRICT=0` turn strict ON, and nothing else goes red.
    #[test]
    fn a_switch_is_off_unless_set_to_something_other_than_an_off_spelling() {
        for off in ["", "0", "false", "FALSE", " 0 ", "False\t"] {
            assert!(!flag_value_is_on(off), "{off:?} must read as off");
        }
        for on in ["1", "true", "yes", "on", " 1 "] {
            assert!(flag_value_is_on(on), "{on:?} must read as on");
        }
    }

    // ── the wrapper ─────────────────────────────────────────────────────

    /// The wrapper is fixed (SPEC §1.2): nothing is inferred from the body
    /// and nothing is injected into it.
    #[test]
    fn the_program_is_the_fixed_wrapper_around_the_verbatim_body() {
        let program = program_source("let n = 1;\nrsx! { p { \"{n}\" } }");
        let expected = concat!(
            "use hikari_components::*;\n",
            "use hikari_components::prelude::*;\n",
            "\n",
            "fn main() {\n",
            "    let vnode: VNode = {\n",
            "let n = 1;\n",
            "rsx! { p { \"{n}\" } }\n",
            "    };\n",
            "    print!(\"{}\", vnode.render_to_html());\n",
            "}\n",
        );
        assert_eq!(program, expected);
        // The body starts on line 6 of the generated file.
        let body_line = program
            .lines()
            .position(|line| line.starts_with("let n = 1;"))
            .unwrap();
        assert_eq!(body_line + 1, 6);
        // A body that ends in a line comment must not swallow the closing
        // brace into the comment.
        assert!(program_source("div {} // note").contains("// note\n    };"));
    }

    #[test]
    fn a_bare_element_body_gets_no_implicit_rsx() {
        // The first compiler wrapped anything that did not start with `rsx`
        // in `rsx! { … }`. That is gone: a bare element is not a block tail
        // and must fail to compile as itself.
        let program = program_source("div { \"x\" }");
        assert!(!program.contains("rsx! { div"), "{program}");
        assert!(
            program.contains("let vnode: VNode = {\ndiv { \"x\" }\n    };"),
            "{program}"
        );
    }

    // ── dependencies ────────────────────────────────────────────────────

    /// The default block mirrors lagrange's own manifest. This is the drift
    /// guard: the first compiler re-typed the requirements by hand and fell
    /// two minor releases behind.
    #[test]
    fn the_default_dependencies_mirror_lagranges_own_manifest() {
        let deps = dependency_table(&LiveDeps::Mirror).unwrap();
        let own: toml::Value = toml::from_str(OWN_MANIFEST).unwrap();
        let own = own["dependencies"].as_table().unwrap();
        for name in MIRRORED_CRATES {
            let expected = match &own[name] {
                toml::Value::String(requirement) => requirement.clone(),
                toml::Value::Table(spec) => spec["version"].as_str().unwrap().to_string(),
                other => panic!("{name} is {other:?}"),
            };
            assert_eq!(deps[name].as_str(), Some(expected.as_str()), "{name}");
            // Two-segment carets, the family's dependency declaration law.
            assert!(expected.starts_with("^0."), "{name} = {expected:?}");
        }
        // Exactly the four: nothing else from lagrange leaks in.
        assert_eq!(deps.len(), MIRRORED_CRATES.len());
    }

    /// The mirror really is read from the manifest, not hard-coded: point the
    /// parser at another manifest and it reports that one.
    #[test]
    fn the_mirror_is_parsed_from_a_manifest() {
        let other = "[dependencies]\n".to_string()
            + &MIRRORED_CRATES
                .iter()
                .map(|name| format!("{name} = \"=9.9\"\n"))
                .collect::<String>();
        let parsed = mirrored_dependencies_of(&other).unwrap();
        for name in MIRRORED_CRATES {
            assert_eq!(parsed[name].as_str(), Some("=9.9"));
        }
        // A crate lagrange no longer depends on is an error naming it, not a
        // silently missing dependency.
        let gone = "[dependencies]\nhikari-components = \"0.6\"\n";
        let err = mirrored_dependencies_of(gone).unwrap_err();
        assert!(
            err.contains("tairitsu-vdom") && err.contains("MIRRORED_CRATES"),
            "{err}"
        );
        // So is one that declares only a path.
        let path_only = &MIRRORED_CRATES
            .iter()
            .map(|name| format!("[dependencies.{name}]\npath = \"../{name}\"\n"))
            .collect::<String>();
        let err = mirrored_dependencies_of(path_only).unwrap_err();
        assert!(err.contains("declares no version requirement"), "{err}");
        assert!(mirrored_dependencies_of("not toml [")
            .unwrap_err()
            .contains("not valid TOML"));
        assert!(mirrored_dependencies_of("[package]\nname = \"x\"\n")
            .unwrap_err()
            .contains("no [dependencies]"));
    }

    #[test]
    fn a_dependencies_file_is_used_verbatim_with_paths_resolved_against_it() {
        let dir = tempfile::tempdir().unwrap();
        // The file sits one level below the checkout it points at.
        let subdir = dir.path().join("scripts");
        std::fs::create_dir_all(&subdir).unwrap();
        let file = subdir.join("live-deps.toml");
        std::fs::write(
            &file,
            "[dependencies]\n\
             hikari-components = { path = \"../packages/components\", version = \"0.6\" }\n\
             tairitsu-macros = \"^0.5\"\n\
             serde = { version = \"1\", features = [\"derive\"] }\n\
             [patch.crates-io]\n\
             nothing = \"else is read\"\n",
        )
        .unwrap();
        let deps = dependency_table(&LiveDeps::File(file.clone())).unwrap();
        let path = Path::new(deps["hikari-components"]["path"].as_str().unwrap());
        assert!(path.is_absolute(), "{}", path.display());
        assert!(path.ends_with("packages/components"), "{}", path.display());
        assert_eq!(deps["hikari-components"]["version"].as_str(), Some("0.6"));
        // The rest of the table travels untouched…
        assert_eq!(deps["tairitsu-macros"].as_str(), Some("^0.5"));
        assert_eq!(deps["serde"]["features"].as_array().unwrap().len(), 1);
        // …and only [dependencies] is taken.
        assert_eq!(deps.len(), 3);
        assert!(deps.get("patch").is_none(), "only [dependencies] is taken");
    }

    /// A dependency written as its own `[dependencies.<name>]` section and
    /// one written inline are the same table by the time cargo reads them;
    /// both carry a path and both are resolved.
    #[test]
    fn a_dotted_section_dependency_is_resolved_like_an_inline_one() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("deps.toml");
        std::fs::write(
            &file,
            "[dependencies.x]\npath = \"./crates/./x\"\n[dependencies.y]\npath = \"../../up/y\"\n",
        )
        .unwrap();
        let deps = dependency_table(&LiveDeps::File(file)).unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        assert_eq!(
            Path::new(deps["x"]["path"].as_str().unwrap()),
            base.join("crates/x")
        );
        // `../../up/y` climbs out of the file's directory AND its parent.
        assert_eq!(
            Path::new(deps["y"]["path"].as_str().unwrap()),
            base.parent().unwrap().parent().unwrap().join("up/y")
        );
    }

    #[test]
    fn an_absolute_path_dependency_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("deps.toml");
        std::fs::write(
            &file,
            "[dependencies]\nx = { path = \"/abs/x\" }\ny = \"1\"\n",
        )
        .unwrap();
        let deps = dependency_table(&LiveDeps::File(file)).unwrap();
        assert_eq!(deps["x"]["path"].as_str(), Some("/abs/x"));
        assert_eq!(deps["y"].as_str(), Some("1"));
    }

    #[test]
    fn a_broken_dependencies_file_is_an_error_that_names_it() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope.toml");
        let err = dependency_table(&LiveDeps::File(missing.clone())).unwrap_err();
        assert!(err.contains("nope.toml"), "{err}");

        let empty = dir.path().join("empty.toml");
        std::fs::write(&empty, "[site]\ntitle = \"x\"\n").unwrap();
        let err = dependency_table(&LiveDeps::File(empty.clone())).unwrap_err();
        assert!(err.contains("no [dependencies] table"), "{err}");

        let broken = dir.path().join("broken.toml");
        std::fs::write(&broken, "[dependencies]\nx = \n").unwrap();
        let err = dependency_table(&LiveDeps::File(broken.clone())).unwrap_err();
        assert!(err.contains("not valid TOML"), "{err}");
    }

    #[test]
    fn lexical_normalization_claims_nothing_from_the_file_system() {
        assert_eq!(
            lexical_normalize(Path::new("/a/./b/../c/../../d")),
            Path::new("/d")
        );
        assert_eq!(
            lexical_normalize(Path::new("../../up")),
            Path::new("../../up")
        );
        assert_eq!(
            lexical_normalize(Path::new("a/../../../../b")),
            Path::new("../../../b")
        );
        assert_eq!(lexical_normalize(Path::new("/../../x")), Path::new("/x"));
    }

    // ── the workspace ───────────────────────────────────────────────────

    fn examples() -> Vec<RustExample> {
        ["rsx! { a {} }", "rsx! { b {} }"]
            .iter()
            .map(|source| RustExample {
                source: source.to_string(),
                locations: Vec::new(),
            })
            .collect()
    }

    #[test]
    fn the_workspace_declares_one_bin_per_example() {
        let examples = examples();
        let deps = dependency_table(&LiveDeps::Mirror).unwrap();
        let workspace = Workspace::write(&examples, &deps, None).unwrap();
        let root = workspace.root().to_path_buf();
        let target = workspace.target_dir().to_path_buf();
        let manifest = std::fs::read_to_string(root.join("Cargo.toml")).unwrap();
        let doc: toml::Value = toml::from_str(&manifest).unwrap();
        let bins = doc["bin"].as_array().unwrap();
        let names: Vec<&str> = bins.iter().map(|b| b["name"].as_str().unwrap()).collect();
        let expected: Vec<String> = examples.iter().map(|e| bin_name(&e.source)).collect();
        let expected: Vec<&str> = expected.iter().map(String::as_str).collect();
        assert_eq!(names, expected);
        for bin in bins {
            // Every declared source exists and is the wrapped body.
            let source = std::fs::read_to_string(root.join(bin["path"].as_str().unwrap())).unwrap();
            assert!(
                source
                    .starts_with("use hikari_components::*;\nuse hikari_components::prelude::*;\n"),
                "{source}"
            );
            assert!(
                source.ends_with("print!(\"{}\", vnode.render_to_html());\n}\n"),
                "{source}"
            );
        }
        // Standalone workspace, private package, nothing paid in debug info.
        assert_eq!(doc["workspace"]["resolver"].as_str(), Some("2"));
        assert_eq!(doc["package"]["publish"].as_bool(), Some(false));
        assert_eq!(doc["profile"]["dev"]["debug"].as_integer(), Some(0));
        assert_eq!(
            doc["dependencies"]["hikari-components"].as_str(),
            Some("^0.6")
        );
        // …and the manifest parses as a whole document: a table-valued
        // dependency must land under [dependencies.…], never at the root.
        let mut with_table = deps.clone();
        with_table.insert(
            "local".to_string(),
            toml::Value::Table(
                toml::from_str::<toml::Value>("path = \"/x\"\n")
                    .unwrap()
                    .as_table()
                    .unwrap()
                    .clone(),
            ),
        );
        let nested =
            toml::from_str::<toml::Value>(&workspace_manifest(&examples, &with_table).unwrap())
                .unwrap();
        assert_eq!(nested["dependencies"]["local"]["path"].as_str(), Some("/x"));
        assert!(
            nested.get("local").is_none(),
            "a table must not escape to the root: {nested}"
        );
        // The scratch is not the site output: it is under the temp dir…
        assert!(root.starts_with(std::env::temp_dir()), "{}", root.display());
        assert_eq!(target, root.join("target"));
        drop(workspace);
        // …and it goes away with the build.
        assert!(
            !root.exists(),
            "the scratch workspace is removed with the build"
        );
    }

    #[test]
    fn a_cached_workspace_keeps_its_build_output_across_builds() {
        let examples = examples();
        let cache = tempfile::tempdir().unwrap();
        let deps = dependency_table(&LiveDeps::Mirror).unwrap();
        let first = Workspace::write(&examples, &deps, Some(cache.path())).unwrap();
        assert_eq!(first.root(), cache.path().join("workspace"));
        assert_eq!(first.target_dir(), cache.path().join("target"));
        std::fs::create_dir_all(first.target_dir()).unwrap();
        std::fs::write(first.target_dir().join("marker"), "compiled dependencies").unwrap();
        // A stale source from an earlier build must not survive a rebuild.
        std::fs::write(first.root().join("src/stale.rs"), "fn main() {}").unwrap();
        drop(first);
        // The sources are rewritten in place (same path → same cargo package
        // identity → the dependencies' fingerprints stay valid)…
        let second = Workspace::write(&examples[..1], &deps, Some(cache.path())).unwrap();
        assert_eq!(second.root(), cache.path().join("workspace"));
        assert!(!second.root().join("src/stale.rs").exists());
        assert_eq!(
            std::fs::read_dir(second.root().join("src"))
                .unwrap()
                .count(),
            1
        );
        // …and the build output is left alone, after the drop too.
        drop(second);
        assert_eq!(
            std::fs::read_to_string(cache.path().join("target/marker")).unwrap(),
            "compiled dependencies"
        );
    }

    #[test]
    fn a_filesystem_root_is_never_a_cache() {
        let examples = examples();
        let deps = dependency_table(&LiveDeps::Mirror).unwrap();
        let err = Workspace::write(&examples, &deps, Some(Path::new("/"))).unwrap_err();
        assert!(err.contains("not a filesystem root"), "{err}");
    }

    // ── cargo output ────────────────────────────────────────────────────

    /// The executables come from cargo's own JSON — never from guessing a
    /// `target/debug/<name>` path, which a cross-compile layout would break.
    #[test]
    fn cargo_events_yield_the_built_binaries_and_the_rendered_errors() {
        let stdout = br#"{"reason":"compiler-artifact","target":{"kind":["custom-build"],"name":"build-script-build"},"executable":"/t/debug/build/x"}
{"reason":"compiler-artifact","target":{"kind":["lib"],"name":"hikari_components"},"executable":null}
{"reason":"compiler-message","message":{"level":"warning","rendered":"warning: unused import"}}
{"reason":"compiler-artifact","target":{"kind":["bin"],"name":"demo-aaa"},"executable":"/t/debug/demo-aaa"}
{"reason":"compiler-artifact","target":{"kind":["bin"],"name":"not-requested"},"executable":"/t/debug/other"}
{"reason":"compiler-message","message":{"level":"error","rendered":"error[E0433]: failed to resolve\n --> src/demo-bbb.rs:6:13"}}
    Compiling lagrange-live-demos
"#;
        let (executables, errors) = read_cargo_events(stdout, &["demo-aaa", "demo-bbb"]);
        assert_eq!(
            executables,
            BTreeMap::from([("demo-aaa".to_string(), PathBuf::from("/t/debug/demo-aaa"))])
        );
        assert_eq!(
            errors,
            ["error[E0433]: failed to resolve\n --> src/demo-bbb.rs:6:13"]
        );
    }

    #[test]
    fn the_tail_is_cut_on_a_character_boundary() {
        let cut = tail(&"é".repeat(3000));
        assert_eq!(cut.chars().count(), 2001, "the ellipsis plus the last 2000");
        assert!(cut.starts_with('…'));
        assert_eq!(tail("  short \n"), "short");
    }

    // ── the real toolchain ──────────────────────────────────────────────

    /// The real compiler against a workspace that needs no hikari: a binary
    /// that prints, one that fails to compile, one that panics and one that
    /// never ends. Same trait, same code path as the live demos — only the
    /// dependency table is empty, so this is a few seconds of `cargo` and no
    /// network. Gated behind `LAGRANGE_TEST_LIVE_REAL` because it needs a
    /// toolchain on the host.
    #[test]
    fn live_real_cargo_compiler_builds_runs_and_times_out() {
        if std::env::var("LAGRANGE_TEST_LIVE_REAL").is_err() {
            return;
        }
        let cache = tempfile::tempdir().unwrap();
        let bodies = [
            ("PRINTS", "println!(\"<p>ok</p>\");"),
            ("BROKEN", "no_such_fn();"),
            ("PANICS", "panic!(\"boom\");"),
            ("HANGS", "loop {}"),
        ];
        let examples: Vec<RustExample> = bodies
            .iter()
            .map(|(source, _)| RustExample {
                source: source.to_string(),
                locations: Vec::new(),
            })
            .collect();
        let workspace =
            Workspace::write(&examples, &toml::Table::new(), Some(cache.path())).unwrap();
        // Swap the wrapped bodies for plain programs: this test is about the
        // compiler, not the hikari wrapper.
        for (source, body) in bodies {
            let file = workspace
                .root()
                .join("src")
                .join(format!("{}.rs", bin_name(source)));
            std::fs::write(file, format!("fn main() {{ {body} }}\n")).unwrap();
        }
        let compiler = CargoCompiler::new(
            &workspace,
            &LiveSettings {
                run_timeout: Duration::from_secs(3),
                ..LiveSettings::for_tests(false)
            },
        );
        let names: Vec<String> = examples.iter().map(|e| bin_name(&e.source)).collect();
        let bins: Vec<&str> = names.iter().map(String::as_str).collect();

        // The whole workspace fails on the broken binary, with rustc's own
        // words for it.
        let Err(BuildError::Failed(detail)) = compiler.build(&bins) else {
            panic!("the broken example must fail the whole-workspace build");
        };
        assert!(detail.contains("no_such_fn"), "{detail}");
        assert!(detail.contains(&format!("src/{}.rs", names[1])), "{detail}");

        // Isolation: each binary on its own.
        let prints = compiler.build_one(bins[0]).expect("PRINTS builds alone");
        assert_eq!(compiler.run(&prints).unwrap(), "<p>ok</p>");
        let Err(BuildError::Failed(detail)) = compiler.build_one(bins[1]) else {
            panic!("BROKEN must fail alone too");
        };
        assert!(detail.contains("no_such_fn"), "{detail}");
        let panics = compiler.build_one(bins[2]).expect("PANICS compiles");
        let err = compiler.run(&panics).unwrap_err();
        assert!(err.contains("panicked at") && err.contains("boom"), "{err}");
        assert!(err.contains("exited with"), "{err}");
        let hangs = compiler.build_one(bins[3]).expect("HANGS compiles");
        let started = Instant::now();
        let err = compiler.run(&hangs).unwrap_err();
        assert!(err.contains("did not finish within 3s"), "{err}");
        assert!(
            started.elapsed() < Duration::from_secs(60),
            "the kill took too long"
        );

        // A workspace with nothing broken builds as a whole: every requested
        // binary comes back with an executable that really exists.
        let [good] = &examples[..1] else {
            unreachable!()
        };
        let clean = Workspace::write(
            std::slice::from_ref(good),
            &toml::Table::new(),
            Some(cache.path()),
        )
        .unwrap();
        let file = clean
            .root()
            .join("src")
            .join(format!("{}.rs", bin_name("PRINTS")));
        std::fs::write(file, "fn main() { println!(\"<p>ok</p>\"); }\n").unwrap();
        let compiler = CargoCompiler::new(&clean, &LiveSettings::for_tests(false));
        let built = compiler
            .build(&bins[..1])
            .expect("a clean workspace builds");
        assert_eq!(built.len(), 1);
        let executable = &built[names[0].as_str()];
        assert!(executable.is_file(), "{}", executable.display());
        assert!(
            executable.starts_with(clean.target_dir()),
            "{}",
            executable.display()
        );
        assert_eq!(compiler.run(executable).unwrap(), "<p>ok</p>");
    }
}
