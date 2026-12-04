/// Per-tab PTY session. Each session owns its PTY master fd and shell process.
/// No shared mutable state between sessions — the compiler enforces this.

use anyhow::{Context, Result};
#[cfg(unix)]
use libc;
use crate::integration::Shell;
use portable_pty::{CommandBuilder, MasterPty, NativePtySystem, PtySize, PtySystem};
use serde::{Deserialize, Serialize};
use shell_parser::{is_alt_screen_enter, is_command_start_marker, is_prompt_marker, strip_osc133, strip_pty_modes};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, broadcast};

/// In-flight git fetches keyed by cwd. Each entry is a broadcast sender; all waiters
/// for the same cwd subscribe and receive the same result from one git spawn.
/// Entries are removed once the result is broadcast (new arrivals spawn fresh).
type GitMux = Arc<Mutex<HashMap<PathBuf, broadcast::Sender<Option<serde_json::Value>>>>>;

pub fn git_mux() -> GitMux {
    Arc::new(Mutex::new(HashMap::new()))
}

/// Messages sent from session → WebSocket → frontend.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SessionEvent {
    /// Raw PTY output chunk for this session.
    Output { tab_id: String, data: String },
    /// PTY process exited.
    Exit { tab_id: String, code: i32 },
    /// Shell prompt detected — daimon's OSC 133;A marker (prompt ready).
    Prompt { tab_id: String, context: String },
    /// Command started — daimon's OSC 133;C marker (preexec).
    CommandStart { tab_id: String, command: Option<String> },
    /// Alt-screen entered (vim/nano).
    AltScreenEnter { tab_id: String },
    /// Alt-screen exited.
    AltScreenExit { tab_id: String },
    /// Response to a request command (git status, git log, etc).
    Response { req_id: String, ok: bool, data: serde_json::Value },
    /// A file in ~/.config/daimon/plugins/ was added, changed or removed.
    PluginsChanged,
    /// A file in ~/.config/daimon/specs/ was added, changed or removed.
    SpecsChanged,
    /// Periodic activity probe while a command runs silently (no PTY output).
    /// Fires every ~10 s after 5 s of quiet. Cleared when the prompt returns.
    ActivityProbe {
        tab_id: String,
        /// Milliseconds since last PTY output (or command start if no output yet).
        quiet_ms: i64,
        /// Full process tree rooted at the shell's direct children.
        processes: Vec<ProbeProcess>,
        /// Active network connections across the whole process tree.
        net_connections: Vec<ProbeConn>,
    },
    /// Async git context pushed after a Prompt with gitPending=true.
    GitContext { tab_id: String, context: serde_json::Value },
}

/// One process in the activity probe tree.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeProcess {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
    /// CPU % from `ps` (None if ps unavailable or the process vanished).
    pub cpu_pct: Option<f32>,
}

/// One active network connection from `lsof -i`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeConn {
    pub process: String,
    pub local: String,
    pub remote: String,
    /// TCP state, e.g. "ESTABLISHED", "CLOSE_WAIT". Empty for UDP.
    pub state: String,
}

/// Messages sent frontend → WebSocket → session.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SessionCommand {
    /// Write raw bytes to the PTY (keystrokes, commands). `command`: the command line
    /// this write starts, remembered so a reattaching UI can label the running block.
    Write { tab_id: String, data: String, #[serde(default)] command: Option<String>, #[serde(default)] cwd: Option<String> },
    /// Reattach to a session (after the UI restarted): running command, output, context.
    Attach { req_id: String, tab_id: String },
    /// Make the running full-screen program repaint (after a reattach).
    Redraw { tab_id: String },
    /// Whether the PTY is out of canonical (line) mode: true once a line editor or a
    /// raw-mode program (ssh's live session) owns it. Cooked mode cuts typed lines at
    /// MAX_CANON (1024 bytes on macOS), so long injected lines wait for raw mode.
    TtyRaw { req_id: String, tab_id: String },
    /// Daemon build and session count (the app checks before replacing an old daemon).
    DaemonInfo { req_id: String },
    /// Stop the daemon (ends all sessions).
    Shutdown { req_id: String },
    /// Resize the PTY window.
    Resize { tab_id: String, cols: u16, rows: u16 },
    /// Close/kill the session.
    Close { tab_id: String },
    /// Run `git --no-pager status --porcelain=v1 -b` in cwd.
    GitStatus { req_id: String, cwd: String },
    /// Run `git --no-pager log` in cwd, with the user's extra args (revisions, filters, paths).
    GitLog { req_id: String, cwd: String, limit: usize, #[serde(default)] args: Vec<String> },
    /// Run `git --no-pager branch` in cwd.
    GitBranch { req_id: String, cwd: String },
    /// Run `git --no-pager diff` with optional extra args in cwd.
    GitDiff { req_id: String, cwd: String, args: Vec<String> },
    /// List filesystem paths for autocomplete.
    ListPaths { req_id: String, prefix: String, cwd: String, kind: String },
    /// Full completion: specs + filesystem + manpages via gc-suggest.
    /// `tab_id`: the session typed in — an ssh session completes from its remote folder.
    Complete { req_id: String, buffer: String, cwd: String, #[serde(default)] tab_id: Option<String> },
    /// Spec-backed typo correction for a failed command (e.g. `git stauts` → `git status`).
    Correct { req_id: String, buffer: String },
    /// Remember that a failed command was resolved by running `fix`.
    FixRecord { req_id: String, failed: String, fix: String },
    /// The fix most often applied before to this exact failed command, or null.
    FixLookup { req_id: String, failed: String },
    /// Get files changed in a commit + commit body.
    CommitDetail { req_id: String, hash: String, cwd: String },
    /// Get unified diff for a single file in a commit.
    FileDiff { req_id: String, hash: String, file_path: String, cwd: String },
    /// Full content of a file version: git blob if given/known, else the working-tree file.
    FileContent { req_id: String, blob: String, file_path: String, cwd: String },
    /// Open Graph preview (title, description, image) of a public http(s) URL.
    LinkPreview { req_id: String, url: String },
    /// A remote image as a `data:` URL (fetched like link previews), so the webview never fetches.
    Image { req_id: String, url: String },
    /// Add a command to history (with ms timestamp).
    HistoryAdd { req_id: String, cmd: String, ts: i64 },
    /// List history entries, most-recent first.
    HistoryList { req_id: String, limit: usize },
    /// Save a completed block to the DB.
    BlockSave { req_id: String, block: serde_json::Value },
    /// Load blocks for a session.
    BlockList { req_id: String, session_id: String, limit: usize },
    /// Load recent blocks across all sessions, newest first.
    BlockRecent { req_id: String, limit: usize },
    /// Clear all blocks for a session.
    BlockClear { req_id: String, session_id: String },
    /// FTS5 search across block inputs.
    BlockSearch { req_id: String, query: String, limit: usize },
    /// Search history by substring.
    HistorySearch { req_id: String, query: String, limit: usize },
    /// Delete a command everywhere (history row + matching blocks). Empty cwd = all cwds.
    CommandDelete { req_id: String, input: String, cwd: String },
    /// Newest captured block output for a command (empty cwd = any cwd). Null when none.
    BlockOutput { req_id: String, input: String, cwd: String },
    /// Set a preference value.
    PrefSet { req_id: String, key: String, value: String },
    /// Get a preference value.
    PrefGet { req_id: String, key: String },
    /// Every runtime UI plugin in ~/.config/daimon/plugins/ (source only if approved).
    PluginList { req_id: String },
    /// Every declarative output spec in ~/.config/daimon/specs/ (data-only, no gate).
    SpecList { req_id: String },
    /// Approve a plugin as its file is now, behind an OS admin prompt.
    PluginApprove { req_id: String, name: String },
    /// Rename a plugin file out of the way (`.<file>.quarantined`) so it never loads.
    PluginQuarantine { req_id: String, name: String },
    /// Run a program (no shell) for a plugin and return its exit code and output.
    Exec {
        req_id: String,
        cmd: String,
        #[serde(default)] args: Vec<String>,
        #[serde(default)] cwd: Option<String>,
        #[serde(default)] env: std::collections::HashMap<String, String>,
        #[serde(default = "default_exec_timeout")] timeout_ms: u64,
    },
    /// The env vars plugins want in each prompt's context (`watchEnv`).
    SetContextEnv { req_id: String, names: Vec<String> },
}

fn default_exec_timeout() -> u64 { 10_000 }

/// Pick the shell to run: the user's $SHELL if daimon has integration for it (zsh, bash,
/// fish), else zsh, else bash, since without integration there are no blocks.
/// DAIMON_SHELL overrides it, integration or not.
pub(crate) fn pick_shell() -> (String, Option<Shell>) {
    if let Ok(s) = std::env::var("DAIMON_SHELL") {
        let kind = Shell::of(&s);
        return (s, kind);
    }
    let env_shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty());
    if let Some(s) = &env_shell {
        if let Some(kind) = Shell::of(s) {
            return (s.clone(), Some(kind));
        }
    }
    let fallbacks = [
        "/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh", "/opt/homebrew/bin/zsh",
        "/bin/bash", "/usr/bin/bash",
    ];
    if let Some(p) = fallbacks.iter().find(|p| std::path::Path::new(p).exists()) {
        tracing::info!("$SHELL {env_shell:?} has no daimon integration — using {p}");
        return (p.to_string(), Shell::of(p));
    }
    tracing::warn!("neither zsh nor bash found — falling back to $SHELL; shell integration will be unavailable");
    (env_shell.unwrap_or_else(|| "/bin/sh".into()), None)
}

/// What a reconnecting UI needs to pick a session back up (see `Session::attach`).
#[derive(Default)]
struct SessionState {
    /// A command is running (between OSC 133;C and the next 133;A).
    running: bool,
    /// What the UI said it was running (the `command` field of the Write that started it).
    command: Option<String>,
    command_hint: Option<String>,
    started_at: i64,
    /// ms timestamp of the last PTY output chunk while running (for quiet detection).
    last_output_at: i64,
    alt_screen: bool,
    /// Output of the running command as sent to the UI — the tail, capped.
    output: String,
    /// JSON context from the last prompt (cwd, git, …).
    context: Option<String>,
    exited: bool,
    size: (u16, u16),
    modes: Modes,
}

const REPLAY_LIMIT: usize = 2 << 20;

impl SessionState {
    /// Keep the last REPLAY_LIMIT bytes. Trims only once the buffer reaches twice that, so
    /// the move is amortised: PTY reads are a few hundred bytes, and shifting 2 MB on every
    /// one of them made this the daemon's hottest spot.
    fn push_output(&mut self, data: &str) {
        self.output.push_str(data);
        if self.output.len() > 2 * REPLAY_LIMIT {
            let mut cut = self.output.len() - REPLAY_LIMIT;
            while !self.output.is_char_boundary(cut) { cut += 1; }
            self.output.drain(..cut);
        }
    }

    /// The replayable tail (at most REPLAY_LIMIT bytes).
    fn replay_tail(&self) -> &str {
        let mut cut = self.output.len().saturating_sub(REPLAY_LIMIT);
        while !self.output.is_char_boundary(cut) { cut += 1; }
        &self.output[cut..]
    }
}

/// Terminal modes a program set that a fresh terminal must be told again on reattach:
/// private modes (mouse, bracketed paste, cursor, …) and the kitty keyboard flags stack.
#[derive(Default)]
struct Modes {
    private: std::collections::BTreeMap<u16, bool>,
    kitty_main: Vec<u32>,
    kitty_alt: Vec<u32>,
}

const TRACKED_MODES: &[u16] = &[25, 1000, 1001, 1002, 1003, 1004, 1005, 1006, 1015, 2004];

impl Modes {
    fn track(&mut self, s: &str, alt: bool) {
        static PRIV: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
        static KITTY: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
        let priv_re = PRIV.get_or_init(|| regex_lite::Regex::new(r"\x1b\[\?([0-9;]+)([hl])").unwrap());
        let kitty_re = KITTY.get_or_init(|| regex_lite::Regex::new(r"\x1b\[([><=])([0-9]*)(?:;([0-9]*))?u").unwrap());
        // Runs on every PTY read: only scan (slow in regex-lite) when a match is possible.
        let has_priv = s.contains("\x1b[?");
        let has_kitty = s.contains("\x1b[>") || s.contains("\x1b[<") || s.contains("\x1b[=");
        if !has_priv && !has_kitty { return; }
        for c in priv_re.captures_iter(s) {
            let on = &c[2] == "h";
            for code in c[1].split(';').filter_map(|n| n.parse::<u16>().ok()) {
                if TRACKED_MODES.contains(&code) { self.private.insert(code, on); }
            }
        }
        let stack = if alt { &mut self.kitty_alt } else { &mut self.kitty_main };
        for c in kitty_re.captures_iter(s) {
            let n: u32 = c[2].parse().unwrap_or(0);
            match &c[1] {
                ">" => { stack.push(n); if stack.len() > 16 { stack.remove(0); } }
                "<" => { let k = (n.max(1) as usize).min(stack.len()); stack.truncate(stack.len() - k); }
                _ => {
                    // CSI = flags ; mode u — 1 set, 2 or, 3 and-not
                    let cur = stack.last().copied().unwrap_or(0);
                    let new = match c.get(3).map(|m| m.as_str()).unwrap_or("1") {
                        "2" => cur | n,
                        "3" => cur & !n,
                        _ => n,
                    };
                    if let Some(top) = stack.last_mut() { *top = new } else { stack.push(new) }
                }
            }
        }
    }

    fn kitty(stack: &[u32]) -> String {
        stack.iter().map(|f| format!("\x1b[>{f}u")).collect()
    }

    /// Sequences that restore these modes in a fresh terminal: each screen's kitty
    /// keyboard stack (main first, then switch to the alternate screen if it's active),
    /// then the private modes.
    fn prelude(&self, alt: bool) -> String {
        let mut s = Self::kitty(&self.kitty_main);
        if alt {
            s.push_str("\x1b[?1049h");
            s.push_str(&Self::kitty(&self.kitty_alt));
        }
        for (code, on) in &self.private {
            s.push_str(&format!("\x1b[?{}{}", code, if *on { 'h' } else { 'l' }));
        }
        s
    }
}

/// Reply to `attach`: everything a UI needs to show this session as it is now.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachInfo {
    pub exists: bool,
    pub running: bool,
    pub command: Option<String>,
    pub started_at: i64,
    pub alt_screen: bool,
    /// For a running command: the output so far (block commands), or the modes to
    /// restore (full-screen programs, which are made to redraw instead).
    pub output: String,
    pub context: Option<String>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Longest prefix of `buf` that is complete UTF-8 (a multi-byte character split across
/// reads stays in the buffer for the next read).
fn take_utf8(buf: &mut Vec<u8>) -> String {
    let valid = match std::str::from_utf8(buf) {
        Ok(_) => buf.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => buf.len(), // invalid bytes: decode lossily
    };
    let rest = buf.split_off(valid);
    let s = String::from_utf8_lossy(buf).into_owned();
    *buf = rest;
    s
}

/// True if `s` ends inside an OSC (ESC ]), APC (ESC _) or DCS (ESC P) string.
fn has_open_string(s: &str) -> bool {
    let mut rest = s;
    while let Some(i) = rest.find('\x1b') {
        let after = &rest[i + 1..];
        if let Some(kind) = after.chars().next().filter(|c| matches!(c, ']' | '_' | 'P')) {
            let body = &after[1..];
            let st = body.find("\x1b\\");
            let end = if kind == ']' { [body.find('\x07'), st].into_iter().flatten().min() } else { st };
            match end {
                None => return true,
                Some(e) => { rest = &body[e..]; continue; }
            }
        }
        rest = after;
    }
    false
}

/// Don't hold back output forever waiting for a terminator.
const HOLD_LIMIT: usize = 32 << 20;

pub struct Session {
    pub tab_id: String,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Box<dyn MasterPty + Send>,
    state: Arc<Mutex<SessionState>>,
    /// PID of the shell process (for activity probing).
    pub _shell_pid: Option<u32>,
}

impl Session {
    /// Spawn a new PTY session running the user's default shell.
    /// Streams output to `event_tx` until the shell exits.
    pub fn spawn(tab_id: String, event_tx: mpsc::Sender<SessionEvent>, cwd: Option<String>, git_mux: GitMux) -> Result<Self> {
        let pty_system = NativePtySystem::default();
        let pair = pty_system
            .openpty(PtySize { rows: 24, cols: 120, pixel_width: 0, pixel_height: 0 })
            .context("openpty failed")?;

        let (shell, kind) = pick_shell();
        let mut cmd = CommandBuilder::new(&shell);
        // The daemon's own PATH is the shell's resolved one (shell_env.rs); the shell runs
        // its startup files itself, so it starts from what the daemon inherited.
        if let Some(path) = crate::shell_env::inherited_path() {
            cmd.env("PATH", path);
        }
        // Start in the given dir if it exists, else the user's home.
        let start = cwd
            .filter(|c| std::path::Path::new(c).is_dir())
            .map(std::path::PathBuf::from)
            .or_else(dirs::home_dir);
        if let Some(dir) = start {
            cmd.cwd(dir);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("TERM_PROGRAM", "daimon");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("FORCE_COLOR", "1");
        cmd.env("CLICOLOR_FORCE", "1");
        // prompt_toolkit's CPR round-trip through the browser WS exceeds its 2s timeout,
        // causing "WARNING: your terminal doesn't support CPR". Disable CPR probing.
        cmd.env("PROMPT_TOOLKIT_NO_CPR", "1");
        // Git plumbing vars from whatever launched the daemon must not reach the user's shell.
        for var in &["GIT_EDITOR", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES"] {
            cmd.env_remove(var);
        }
        // Login shell + daimon's OSC 133 hooks (see integration.rs).
        crate::integration::configure(&mut cmd, kind);

        let mut child = pair.slave.spawn_command(cmd).context("spawn shell failed")?;
        let shell_pid = child.process_id();
        let writer: Box<dyn Write + Send> = pair.master.take_writer().context("take_writer")?;
        let mut reader = pair.master.try_clone_reader().context("clone_reader")?;
        let master = pair.master;

        let writer = Arc::new(Mutex::new(writer));
        let state = Arc::new(Mutex::new(SessionState { size: (120, 24), ..Default::default() }));
        let tx = event_tx;
        let tid = tab_id.clone();
        let reply_writer = writer.clone();
        let st = state.clone();
        let rt = tokio::runtime::Handle::current();

        // One dedicated reader thread per session — owns the PTY master reader.
        // No shared state with other sessions.
        std::thread::spawn(move || {
            let mut buf = [0u8; 16384];
            let mut bytes: Vec<u8> = Vec::new(); // incomplete UTF-8 carried across reads
            let mut pending = String::new(); // incomplete OSC/APC/DCS carried across reads
            let mut graphics = crate::kitty_graphics::KittyGraphics::default();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        bytes.extend_from_slice(&buf[..n]);
                        pending.push_str(&take_utf8(&mut bytes));

                        // Wait for the rest of an unterminated OSC/APC/DCS string.
                        if pending.len() < HOLD_LIMIT && has_open_string(&pending) {
                            continue;
                        }

                        // Kitty graphics → inline images; answer the program's queries.
                        let (raw, replies) = graphics.process(&std::mem::take(&mut pending));
                        if !replies.is_empty() {
                            let mut w = reply_writer.lock().unwrap();
                            for r in replies { let _ = w.write_all(r.as_bytes()); }
                        }

                        // Detect semantic events before any stripping
                        let alt_enter = is_alt_screen_enter(&raw);
                        let alt_exit = raw.contains("\x1b[?1049l");
                        let prompt = is_prompt_marker(&raw);
                        let cmd_start = is_command_start_marker(&raw);
                        // What follows the prompt mark is the shell's prompt, not output: e.g.
                        // zsh's PROMPT_SP "%" mark, which themes like Powerlevel10k turn back on.
                        let raw = match prompt_mark_end(&raw) {
                            Some(end) => raw[..end].to_string(),
                            None => raw,
                        };

                        // Strip PTY mode sequences + OSC 133 markers (already detected above).
                        // OSC 8 hyperlinks pass through: xterm and the block renderer both handle them.
                        let data = strip_osc133(&strip_pty_modes(&raw));

                        let mut alt_exit_implicit = false;
                        {
                            let mut s = st.lock().unwrap();
                            if cmd_start {
                                s.running = true;
                                s.command = s.command_hint.take();
                                s.started_at = now_ms();
                                s.last_output_at = s.started_at;
                                s.output.clear();
                                s.modes = Modes::default();
                            }
                            if alt_enter { s.alt_screen = true; }
                            let alt = s.alt_screen;
                            s.modes.track(&raw, alt);
                            if alt_exit { s.alt_screen = false; s.modes.kitty_alt.clear(); }
                            if s.running {
                                s.push_output(&data);
                                s.last_output_at = now_ms();
                            }
                            if prompt {
                                s.running = false;
                                // A prompt while still flagged alt-screen means the program left
                                // the alt screen without emitting 1049l (e.g. SIGINT'd mid-launch,
                                // before it installed its cleanup). Tell the UI so it leaves
                                // interactive mode — otherwise the composer stays hidden.
                                alt_exit_implicit = s.alt_screen;
                                s.alt_screen = false;
                                if let Some(ctx) = extract_context_json(&raw) { s.context = Some(ctx); }
                            }
                        }

                        // CommandStart must precede this read's Output: when a fast command's
                        // 133;C, output and 133;A all land in one read, the UI flips its
                        // "command started" gate on CommandStart and would otherwise discard
                        // the Output that arrived first, losing the whole block's output.
                        // The command echo is in an earlier read (already gated out), not here.
                        if cmd_start {
                            let command = st.lock().unwrap().command.clone();
                            let _ = tx.blocking_send(SessionEvent::CommandStart { tab_id: tid.clone(), command });
                            // Spawn quiet-activity probe: fires every 10 s after 5 s of silence.
                            if let Some(pid) = shell_pid {
                                let probe_st = st.clone();
                                let probe_tx = tx.clone();
                                let probe_tid = tid.clone();
                                std::thread::spawn(move || {
                                    activity_probe(probe_tid, pid, probe_st, probe_tx);
                                });
                            }
                        }
                        let _ = tx.blocking_send(SessionEvent::Output {
                            tab_id: tid.clone(),
                            data: data.clone(),
                        });
                        if alt_enter {
                            let _ = tx.blocking_send(SessionEvent::AltScreenEnter { tab_id: tid.clone() });
                        }
                        if alt_exit || alt_exit_implicit {
                            let _ = tx.blocking_send(SessionEvent::AltScreenExit { tab_id: tid.clone() });
                        }
                        if prompt {
                            let ctx = extract_context_json(&raw).unwrap_or_default();
                            let _ = tx.blocking_send(SessionEvent::Prompt {
                                tab_id: tid.clone(),
                                context: ctx.clone(),
                            });
                            // If the shell flagged gitPending, spawn async git fetch via mux.
                            let pending_git = serde_json::from_str::<serde_json::Value>(ctx.as_str())
                                .ok()
                                .and_then(|v| v.get("gitPending").and_then(|b| b.as_bool()))
                                .unwrap_or(false);
                            let cwd_for_git = serde_json::from_str::<serde_json::Value>(ctx.as_str())
                                .ok()
                                .and_then(|v| v.get("pwd").and_then(|p| p.as_str()).map(PathBuf::from));
                            if pending_git {
                                if let Some(cwd_path) = cwd_for_git {
                                    let push_tid = tid.clone();
                                    let push_tx = tx.clone();
                                    let mux = git_mux.clone();
                                    rt.spawn(async move {
                                        let mut rx = {
                                            let mut map = mux.lock().unwrap();
                                            if let Some(sender) = map.get(&cwd_path) {
                                                sender.subscribe()
                                            } else {
                                                let (tx_bc, rx) = broadcast::channel(1);
                                                map.insert(cwd_path.clone(), tx_bc.clone());
                                                let cwd_str = cwd_path.to_string_lossy().into_owned();
                                                let mux2 = mux.clone();
                                                tokio::spawn(async move {
                                                    let result = tokio::task::spawn_blocking(move || {
                                                        crate::precmd_git::git_context(&cwd_str)
                                                    }).await.ok().flatten();
                                                    mux2.lock().unwrap().remove(&cwd_path);
                                                    let _ = tx_bc.send(result);
                                                });
                                                rx
                                            }
                                        };
                                        if let Ok(Some(ctx)) = rx.recv().await {
                                            let _ = push_tx.send(SessionEvent::GitContext {
                                                tab_id: push_tid,
                                                context: ctx,
                                            }).await;
                                        }
                                    });
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }

            st.lock().unwrap().exited = true;
            let code = child.wait().map(|s| s.exit_code() as i32).unwrap_or(-1);
            let _ = tx.blocking_send(SessionEvent::Exit { tab_id: tid, code });
        });

        Ok(Self { tab_id, writer, master, state, _shell_pid: shell_pid })
    }

    pub fn write(&self, data: &str, command: Option<String>) -> Result<()> {
        if self.state.lock().unwrap().exited {
            anyhow::bail!("session exited");
        }
        if command.is_some() {
            self.state.lock().unwrap().command_hint = command;
        }
        let mut w = self.writer.lock().unwrap();
        w.write_all(data.as_bytes())?;
        Ok(())
    }
    #[cfg(unix)]
    pub fn tty_raw(&self) -> bool {
        let Some(fd) = self.master.as_raw_fd() else { return false };
        let mut t: libc::termios = unsafe { std::mem::zeroed() };
        unsafe { libc::tcgetattr(fd, &mut t) == 0 && t.c_lflag & libc::ICANON == 0 }
    }
    #[cfg(not(unix))]
    pub fn tty_raw(&self) -> bool { true }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        tracing::debug!("resize tab={} {}x{}", self.tab_id, cols, rows);
        self.master.resize(PtySize { cols, rows, pixel_width: 0, pixel_height: 0 })?;
        self.state.lock().unwrap().size = (cols, rows);
        Ok(())
    }

    /// Snapshot for a reconnecting UI. A full-screen program can't be replayed from a
    /// capped byte tail, so it only gets its modes restored; the UI then asks for a
    /// `redraw` once its terminal is ready to receive one.
    /// An ssh session's remote folder, as its last prompt listed it (shell-integration/
    /// daimonify.sh: "ls", base64 lines, folders ending in `/`) — when that folder is `cwd`.
    /// None for a local shell: completion reads this machine's disk then.
    pub fn remote_listing(&self, cwd: &str) -> Option<Vec<(String, bool)>> {
        use base64::{engine::general_purpose::STANDARD as B64, Engine};
        let ctx: serde_json::Value = serde_json::from_str(self.state.lock().unwrap().context.as_deref()?).ok()?;
        ctx.get("ssh")?;
        if ctx.get("pwd")?.as_str()? != cwd {
            return None;
        }
        let bytes = B64.decode(ctx.get("ls")?.as_str()?).ok()?;
        Some(
            String::from_utf8_lossy(&bytes)
                .lines()
                .filter(|l| !l.is_empty() && *l != "./" && *l != "../")
                .map(|l| match l.strip_suffix('/') {
                    Some(dir) => (dir.to_string(), true),
                    None => (l.to_string(), false),
                })
                .collect(),
        )
    }

    pub fn attach(&self) -> AttachInfo {
        let s = self.state.lock().unwrap();
        AttachInfo {
            exists: !s.exited,
            running: s.running && !s.exited,
            command: s.command.clone(),
            started_at: s.started_at,
            alt_screen: s.alt_screen,
            output: if !s.running {
                String::new()
            } else if s.alt_screen {
                s.modes.prelude(true)
            } else {
                format!("{}{}", s.modes.prelude(false), s.replay_tail())
            },
            context: s.context.clone(),
        }
    }

    /// Make the running program repaint: resize to one row less and back (SIGWINCH).
    pub fn redraw(&self) {
        let (cols, rows) = self.state.lock().unwrap().size;
        let _ = self.master.resize(PtySize { cols, rows: rows.saturating_sub(1).max(1), pixel_width: 0, pixel_height: 0 });
        std::thread::sleep(std::time::Duration::from_millis(30));
        let _ = self.master.resize(PtySize { cols, rows, pixel_width: 0, pixel_height: 0 });
    }
}

/// Probe child-process activity while a command runs silently.
/// Runs on its own thread; exits as soon as the session is no longer running.
/// Waits 5 s before the first probe, then repeats every 10 s.
fn activity_probe(tab_id: String, shell_pid: u32, state: Arc<Mutex<SessionState>>, tx: mpsc::Sender<SessionEvent>) {
    const QUIET_THRESHOLD_MS: i64 = 5_000;
    const PROBE_INTERVAL_MS: u64 = 10_000;

    std::thread::sleep(std::time::Duration::from_millis(QUIET_THRESHOLD_MS as u64));

    loop {
        let (running, last_out, started) = {
            let s = state.lock().unwrap();
            (s.running, s.last_output_at, s.started_at)
        };
        if !running { break; }

        let now = now_ms();
        let quiet_ms = now - last_out.max(started);
        if quiet_ms < QUIET_THRESHOLD_MS { break; } // output resumed — stop probing

        // pgrep -P <shell_pid> recursively: full process tree
        let processes = probe_process_tree(shell_pid);

        // lsof -i across all pids: active TCP/UDP connections with state
        let all_pids: Vec<u32> = processes.iter().map(|p| p.pid).collect();
        let net_connections = if all_pids.is_empty() { vec![] } else { probe_network(&all_pids, &processes) };
        let _ = tx.blocking_send(SessionEvent::ActivityProbe {
            tab_id: tab_id.clone(),
            quiet_ms,
            processes,
            net_connections,
        });

        std::thread::sleep(std::time::Duration::from_millis(PROBE_INTERVAL_MS));
    }
}

/// BFS walk of the process tree rooted at shell_pid's direct children.
/// One `ps` call fetches pid/ppid/cpu/name for all discovered pids at once.
fn probe_process_tree(shell_pid: u32) -> Vec<ProbeProcess> {
    // BFS: collect all descendant PIDs first via repeated pgrep -P
    let mut all_pids: Vec<u32> = vec![];
    let mut frontier: Vec<u32> = vec![shell_pid];
    let mut depth = 0;
    while !frontier.is_empty() && depth < 8 {
        depth += 1;
        let parent_args = frontier.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(",");
        let out = std::process::Command::new("pgrep")
            .args(["-P", &parent_args])
            .output();
        frontier = match out {
            Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout)
                .lines()
                .filter_map(|l| l.trim().parse::<u32>().ok())
                .filter(|p| *p != shell_pid && !all_pids.contains(p))
                .collect(),
            _ => vec![],
        };
        all_pids.extend_from_slice(&frontier);
    }
    if all_pids.is_empty() { return vec![]; }

    // Single ps call: pid, ppid, %cpu, comm for all pids
    let pid_arg = all_pids.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(",");
    let ps_out = std::process::Command::new("ps")
        .args(["-o", "pid=,ppid=,%cpu=,comm=", "-p", &pid_arg])
        .output();
    match ps_out {
        Ok(o) => {
            String::from_utf8_lossy(&o.stdout).lines().filter_map(|line| {
                let mut cols = line.split_whitespace();
                let pid: u32 = cols.next()?.parse().ok()?;
                let ppid: u32 = cols.next()?.parse().ok()?;
                let cpu_pct: f32 = cols.next()?.parse().unwrap_or(0.0);
                let raw_name = cols.next()?;
                let name = raw_name.rsplit('/').next().unwrap_or(raw_name).to_string();
                Some(ProbeProcess { pid, ppid, name, cpu_pct: Some(cpu_pct) })
            }).collect()
        }
        _ => all_pids.iter().map(|&pid| ProbeProcess { pid, ppid: shell_pid, name: pid.to_string(), cpu_pct: None }).collect(),
    }
}

fn probe_network(pids: &[u32], processes: &[ProbeProcess]) -> Vec<ProbeConn> {
    let pid_list = pids.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(",");
    let out = std::process::Command::new("lsof")
        .args(["-i", "-nP", "-a", "-p", &pid_list])
        .output();
    let o = match out {
        Ok(o) if o.status.success() && !o.stdout.is_empty() => o,
        _ => return vec![],
    };
    let text = String::from_utf8_lossy(&o.stdout);
    let mut seen = std::collections::HashSet::new();
    text.lines().skip(1).filter_map(|line| {
        // lsof -nP columns: COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME [STATE]
        // NAME = "local->remote" for TCP, "(LISTEN)" appended for listeners
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 9 { return None; }
        let pid: u32 = cols[1].parse().ok()?;
        let name_col = cols[8];
        // skip LISTEN
        if cols.last().map_or(false, |s| s.contains("LISTEN")) { return None; }
        let state = if cols.len() >= 10 {
            cols[9].trim_matches(|c| c == '(' || c == ')').to_string()
        } else {
            String::new()
        };
        let (local, remote) = if let Some(arrow) = name_col.find("->") {
            (name_col[..arrow].to_string(), name_col[arrow + 2..].to_string())
        } else {
            (name_col.to_string(), String::new())
        };
        if remote.is_empty() { return None; }
        let process = processes.iter()
            .find(|p| p.pid == pid)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| cols[0].to_string());
        let key = format!("{process}{local}{remote}");
        if !seen.insert(key) { return None; }
        Some(ProbeConn { process, local, remote, state })
    }).collect()
}

fn extract_context_json(data: &str) -> Option<String> {
    // Daimon's OSC 133;A<json>ST (fish's own `133;A;…` marks carry none). JSON strings
    // can't hold raw control characters, so the first BEL or ESC ends it.
    let start = data.find(shell_parser::PROMPT_MARKER)? + shell_parser::PROMPT_MARKER.len() - 1;
    let rest = &data[start..];
    let end = rest.find(['\x07', '\x1b'])?;
    Some(rest[..end].to_string())
}

/// Byte offset just past daimon's OSC 133;A mark (BEL or ESC \ terminated).
fn prompt_mark_end(data: &str) -> Option<usize> {
    let start = data.find(shell_parser::PROMPT_MARKER)? + shell_parser::PROMPT_MARKER.len();
    let term = start + data[start..].find(['\x07', '\x1b'])?;
    let len = if data[term..].starts_with("\x1b\\") { 2 } else { 1 };
    Some(term + len)
}

/// Manager: owns all sessions for all tabs.
/// Keyed by tab_id — no session can touch another session's PTY.
pub struct SessionManager {
    sessions: std::collections::HashMap<String, Session>,
    event_tx: mpsc::Sender<SessionEvent>,
    git_mux: GitMux,
}

impl SessionManager {
    pub fn new(event_tx: mpsc::Sender<SessionEvent>) -> Self {
        Self { sessions: Default::default(), event_tx, git_mux: git_mux() }
    }

    pub fn open(&mut self, tab_id: String, cwd: Option<String>) -> Result<()> {
        let session = Session::spawn(tab_id.clone(), self.event_tx.clone(), cwd, self.git_mux.clone())?;
        self.sessions.insert(tab_id, session);
        Ok(())
    }

    pub fn write(&mut self, tab_id: &str, data: &str, command: Option<String>) -> Result<()> {
        self.sessions
            .get(tab_id)
            .context("no session for tab")?
            .write(data, command)
    }

    /// Reattach a UI to a session; `exists: false` if there's no live one.
    pub fn attach(&self, tab_id: &str) -> AttachInfo {
        match self.sessions.get(tab_id) {
            Some(s) => s.attach(),
            None => AttachInfo {
                exists: false, running: false, command: None, started_at: 0,
                alt_screen: false, output: String::new(), context: None,
            },
        }
    }

    pub fn redraw(&self, tab_id: &str) {
        if let Some(s) = self.sessions.get(tab_id) { s.redraw(); }
    }

    pub fn tty_raw(&self, tab_id: &str) -> bool {
        self.sessions.get(tab_id).is_some_and(|s| s.tty_raw())
    }

    pub fn remote_listing(&self, tab_id: &str, cwd: &str) -> Option<Vec<(String, bool)>> {
        self.sessions.get(tab_id)?.remote_listing(cwd)
    }

    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    pub fn resize(&self, tab_id: &str, cols: u16, rows: u16) -> Result<()> {
        self.sessions
            .get(tab_id)
            .context("no session for tab")?
            .resize(cols, rows)
    }

    pub fn close(&mut self, tab_id: &str) {
        if let Some(session) = self.sessions.remove(tab_id) {
            kill_session(&session);
        }
    }

    /// SIGKILL every session's process group. Called on daemon shutdown so no command
    /// outlives the daemon (a program that ignores the PTY's SIGHUP would otherwise orphan).
    pub fn kill_all(&mut self) {
        for session in self.sessions.values() {
            kill_session(session);
        }
        self.sessions.clear();
    }
}

/// Force-kill the shell's process group so any running commands die immediately.
#[cfg(unix)]
fn kill_session(session: &Session) {
    if let Some(pid) = session._shell_pid {
        unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL); }
    }
}
#[cfg(not(unix))]
fn kill_session(_session: &Session) {}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    #[test]
    fn prompt_mark_end_drops_prompt_sp_mark() {
        let s = "out\n\x1b]133;A{\"pwd\":\"/\"}\x1b\\%                 \r \r";
        assert_eq!(&s[..prompt_mark_end(s).unwrap()], "out\n\x1b]133;A{\"pwd\":\"/\"}\x1b\\");
        let bel = "\x1b]133;A{}\x07%";
        assert_eq!(&bel[..prompt_mark_end(bel).unwrap()], "\x1b]133;A{}\x07");
        assert_eq!(prompt_mark_end("no mark"), None);
    }

    /// tty_raw: false while a command runs on a cooked tty, true once it goes non-canonical.
    #[cfg(unix)]
    #[tokio::test]
    async fn tty_raw_follows_icanon() {
        let (tx, _rx) = mpsc::channel(1024);
        let s = Session::spawn("tab-raw".into(), tx, None, crate::session::git_mux()).unwrap();
        let wait = || tokio::time::sleep(std::time::Duration::from_millis(800));
        wait().await;
        s.write("sleep 2\n", None).unwrap();
        wait().await;
        assert!(!s.tty_raw(), "running command on a cooked tty");
        wait().await; wait().await;
        s.write("stty -icanon; sleep 2\n", None).unwrap();
        wait().await;
        assert!(s.tty_raw(), "after stty -icanon");
    }

    /// Session spawns, receives output, exits cleanly.
    #[tokio::test]
    async fn session_spawns_and_exits() {
        let (tx, mut rx) = mpsc::channel(64);
        let session = Session::spawn("tab-1".into(), tx, None, crate::session::git_mux()).unwrap();

        // Run a quick command and exit
        session.write("echo hello_daimon\nexit\n", None).unwrap();

        let mut got_output = false;
        let mut got_exit = false;

        while let Ok(Some(ev)) = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            rx.recv(),
        )
        .await
        {
            match ev {
                SessionEvent::Output { data, .. } => {
                    if data.contains("hello_daimon") { got_output = true; }
                }
                SessionEvent::Exit { .. } => { got_exit = true; break; }
                _ => {}
            }
        }

        assert!(got_output, "expected output containing hello_daimon");
        assert!(got_exit, "expected exit event");
    }

    /// CommandStart is sent before the command's Output (regression: a fast command whose
    /// 133;C, output and prompt coalesce into one PTY read lost its output because the UI
    /// discarded Output that arrived before CommandStart flipped its gate).
    #[tokio::test]
    async fn command_start_precedes_output() {
        let (tx, mut rx) = mpsc::channel(256);
        let session = Session::spawn("tab-ord".into(), tx, None, crate::session::git_mux()).unwrap();
        session.write("echo marker_xyz\nexit\n", None).unwrap();

        let mut seen_cmd_start = false;
        while let Ok(Some(ev)) = tokio::time::timeout(
            std::time::Duration::from_secs(5), rx.recv()).await
        {
            match ev {
                SessionEvent::CommandStart { .. } => seen_cmd_start = true,
                // The chunk carrying the command's own output must not arrive before a
                // CommandStart (shell echo of the typed line is fine before it).
                SessionEvent::Output { data, .. } if data.contains("marker_xyz") && !data.contains("echo marker_xyz") => {
                    assert!(seen_cmd_start, "Output with command result arrived before CommandStart");
                    break;
                }
                SessionEvent::Exit { .. } => break,
                _ => {}
            }
        }
        assert!(seen_cmd_start, "expected a CommandStart event");
    }

    /// Two sessions don't interfere — each gets its own output.
    #[tokio::test]
    async fn two_sessions_independent() {
        let (tx1, mut rx1) = mpsc::channel(64);
        let (tx2, mut rx2) = mpsc::channel(64);

        let s1 = Session::spawn("tab-1".into(), tx1, None, crate::session::git_mux()).unwrap();
        let s2 = Session::spawn("tab-2".into(), tx2, None, crate::session::git_mux()).unwrap();

        s1.write("echo from_tab_1\nexit\n", None).unwrap();
        s2.write("echo from_tab_2\nexit\n", None).unwrap();

        let mut tab1_saw_tab2 = false;

        while let Ok(Some(ev)) = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            rx1.recv(),
        )
        .await
        {
            if let SessionEvent::Output { data, .. } = ev {
                if data.contains("from_tab_2") { tab1_saw_tab2 = true; }
                if data.contains("from_tab_1") { break; }
            }
        }

        // Drain tab2 to avoid leaking threads
        while let Ok(Some(SessionEvent::Exit { .. })) = tokio::time::timeout(
            std::time::Duration::from_secs(5), rx2.recv()).await { break; }

        assert!(!tab1_saw_tab2, "tab-1 must not see tab-2 output");
    }

    /// Writing to a closed session returns an error, doesn't panic.
    #[test]
    fn write_to_missing_session_errors() {
        let (tx, _rx) = mpsc::channel(64);
        let mut mgr = SessionManager::new(tx);
        assert!(mgr.write("nonexistent", "hello\n", None).is_err());
    }
}
