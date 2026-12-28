// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::{hash_map::DefaultHasher, HashMap},
    hash::{Hash, Hasher},
    fs::{self, File},
    io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{atomic::{AtomicU32, Ordering}, Arc, Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{ipc::{Channel, InvokeResponseBody}, AppHandle, Emitter, Manager, State};

struct Session {
    /// Keystrokes and pastes go to a writer thread, so a shell that is slow to read never blocks the window.
    input: std::sync::mpsc::Sender<Vec<u8>>,
    master: Box<dyn MasterPty + Send>,
    run_path: PathBuf,
    pid: Option<u32>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// Temporary tab: its run file is not part of History and is deleted when the tab closes.
    temp: bool,
    /// Set by `pty_keep`: where this once temporary terminal's output is now saved. The reader thread reads it at the end.
    kept: Arc<Mutex<Option<PathBuf>>>,
}

#[derive(Default)]
struct AppState {
    sessions: Mutex<HashMap<u32, Session>>,
    next_id: AtomicU32,
    analysis: Mutex<HashMap<u32, Arc<Analysis>>>, // one line index per open viewer
}

/// Line-offset index over one command's byte range of the run file.
const READ_BATCH: u64 = 32 << 20; // most bytes of lines read in one go
const MAX_LINE: u64 = 8 << 20; // a longer single line is cut when read for the viewer
const MAX_BLOCK_READ: u64 = 64 << 20; // `read_block` (Copy) refuses more than this

/// Absolute file offset of each line start. Kept as 4-byte distances from the first line while they fit (half the memory of
/// plain offsets: a 100-million-line output needs 400 MB instead of 800 MB), and as plain 8-byte offsets when a range is
/// longer than 4 GB or its parts lie further apart than that. The offsets always grow from line to line.
#[derive(Clone)]
enum LineStarts {
    Small { base: u64, v: Vec<u32> },
    Big(Vec<u64>),
}

impl LineStarts {
    fn new() -> Self {
        LineStarts::Small { base: 0, v: Vec::new() }
    }

    fn len(&self) -> usize {
        match self {
            LineStarts::Small { v, .. } => v.len(),
            LineStarts::Big(v) => v.len(),
        }
    }

    fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The offset of line `i` (panics when `i` is out of range, like indexing).
    fn get(&self, i: usize) -> u64 {
        match self {
            LineStarts::Small { base, v } => *base + v[i] as u64,
            LineStarts::Big(v) => v[i],
        }
    }

    fn push(&mut self, p: u64) {
        let big = match self {
            LineStarts::Big(v) => {
                v.push(p);
                return;
            }
            LineStarts::Small { base, v } => {
                if v.is_empty() {
                    *base = p;
                    v.push(0);
                    return;
                }
                match p.checked_sub(*base).and_then(|d| u32::try_from(d).ok()) {
                    Some(d) => {
                        v.push(d);
                        return;
                    }
                    None => {
                        let mut big: Vec<u64> = v.iter().map(|&d| *base + d as u64).collect();
                        big.push(p);
                        big
                    }
                }
            }
        };
        *self = LineStarts::Big(big);
    }

    /// Drops every line that starts at `end` or later.
    fn keep_below(&mut self, end: u64) {
        let (mut lo, mut hi) = (0, self.len());
        while lo < hi {
            let mid = (lo + hi) / 2;
            if self.get(mid) < end {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        match self {
            LineStarts::Small { v, .. } => v.truncate(lo),
            LineStarts::Big(v) => v.truncate(lo),
        }
    }

    fn iter(&self) -> impl Iterator<Item = u64> + '_ {
        (0..self.len()).map(move |i| self.get(i))
    }
}

impl From<Vec<u64>> for LineStarts {
    fn from(v: Vec<u64>) -> Self {
        let mut s = LineStarts::new();
        for p in v {
            s.push(p);
        }
        s
    }
}

impl PartialEq for LineStarts {
    fn eq(&self, other: &Self) -> bool {
        self.len() == other.len() && self.iter().eq(other.iter())
    }
}

impl PartialEq<Vec<u64>> for LineStarts {
    fn eq(&self, other: &Vec<u64>) -> bool {
        self.len() == other.len() && self.iter().eq(other.iter().copied())
    }
}

impl std::fmt::Debug for LineStarts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.iter()).finish()
    }
}

struct Analysis {
    path: PathBuf,
    starts: LineStarts, // absolute file offset of each line start
    end: u64,
    /// Absolute end of each line, only when the lines come from several separate ranges (gaps between them).
    ends: Option<Vec<u64>>,
}

impl Analysis {
    fn line_end(&self, i: usize) -> u64 {
        match &self.ends {
            Some(e) => e[i],
            None if i + 1 < self.starts.len() => self.starts.get(i + 1),
            None => self.end,
        }
    }

    /// The text of lines `from..to`. Lines are read in batches of at most 32 MB, and a single line longer than
    /// 8 MB is cut there with a note, so one huge line cannot use up the memory.
    fn read(&self, from: usize, to: usize) -> Result<Vec<String>, String> {
        let to = to.min(self.starts.len());
        let mut out = Vec::with_capacity(to.saturating_sub(from));
        if from >= to {
            return Ok(out);
        }
        let mut f = File::open(&self.path).map_err(|e| e.to_string())?;
        let mut i = from;
        while i < to {
            let base = self.starts.get(i);
            let mut j = i + 1;
            while j < to && self.line_end(j) - base <= READ_BATCH {
                j += 1;
            }
            let stop = self.line_end(j - 1);
            if j == i + 1 && stop - base > MAX_LINE {
                // one very long line: show its beginning only
                f.seek(SeekFrom::Start(base)).map_err(|e| e.to_string())?;
                let mut buf = vec![0u8; MAX_LINE as usize];
                f.read_exact(&mut buf).map_err(|e| e.to_string())?;
                out.push(format!("{} …[{} more bytes of this line are not shown]", strip_ansi(&buf), stop - base - MAX_LINE));
                i = j;
                continue;
            }
            f.seek(SeekFrom::Start(base)).map_err(|e| e.to_string())?;
            let mut buf = vec![0u8; (stop - base) as usize];
            f.read_exact(&mut buf).map_err(|e| e.to_string())?;
            for k in i..j {
                let s = (self.starts.get(k) - base) as usize;
                let mut e = (self.line_end(k) - base) as usize;
                if e > s && buf[e - 1] == b'\n' {
                    e -= 1;
                }
                out.push(strip_ansi(&buf[s..e]));
            }
            i = j;
        }
        Ok(out)
    }
}

/// One command's output: a byte range of the run file plus its line count and exit code.
#[derive(Clone, Serialize)]
struct Block {
    session: u32,
    id: u32,
    /// Where the typed command begins (after the prompt); `start..end` is the output alone.
    cmd_start: u64,
    start: u64,
    end: u64,
    lines: u64,
    exit: Option<i32>,
    /// Wall-clock time between the output starting and the command finishing.
    ms: u64,
    /// The command line as the shell reported it (marker `133;E`); None: read it from the echo (`cmd_start..start`).
    command: Option<String>,
    /// When the command started, in milliseconds since 1970; 0 = unknown (earlier sessions saved before this was recorded).
    at: u64,
}

/// A command whose output has started but that has not finished yet (shown as "running" in the Commands list).
#[derive(Clone, Serialize)]
struct BlockStart {
    session: u32,
    id: u32,
    cmd_start: u64,
    start: u64,
    command: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum St {
    Normal,
    Esc,
    /// Inside `ESC [ ...`, so its bytes are not taken for printed text.
    Csi,
    Osc,
    OscEsc,
}

/// Scans the raw PTY stream for OSC 133 markers (C = output starts, D = command finished)
/// and counts newlines in between. State survives chunk boundaries.
struct Scanner {
    st: St,
    esc_pos: u64,
    osc: Vec<u8>,
    cur: Option<(u32, u64, u64, u64, Option<String>)>, // id, output start, lines, command start, command text
    b_pos: Option<u64>,
    /// A prompt (marker A) was printed since the current command started: a new C then really is a new command.
    prompt_seen: bool,
    t0: Option<Instant>,
    next_id: u32,
    started: Option<(u32, u64, u64)>, // id, command start, output start of the newest command not yet reported
    /// Secret of this session: the shell integration puts it in every marker (`133;C;TOKEN`, `133;D;EXIT;TOKEN`), and
    /// markers without it are ignored. Without this, any program output (cat, curl, an ssh banner) could print fake
    /// markers and pass itself off as a finished command. `None` accepts every marker (saved history, tests).
    token: Option<String>,
    /// Saved output without a `.token` file: the first prompt marker's secret becomes `token`.
    learn: bool,
    /// Command text from the latest `133;E` marker, used by the next C.
    pending_cmd: Option<String>,
    /// The C marker ended with `;nl` (PowerShell): a newline printed before any text is not part of the output.
    skip_nl: bool,
}

/// A random secret for one shell session (24 hex characters).
fn new_token() -> String {
    let mut b = [0u8; 12];
    #[cfg(unix)]
    {
        if let Ok(mut f) = File::open("/dev/urandom") {
            let _ = f.read_exact(&mut b);
        }
    }
    if b.iter().all(|&x| x == 0) {
        // no /dev/urandom (Windows): std's hasher is seeded randomly by the system
        use std::hash::BuildHasher;
        let rs = std::collections::hash_map::RandomState::new();
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        b[..8].copy_from_slice(&rs.hash_one(nanos).to_le_bytes());
        b[8..].copy_from_slice(&rs.hash_one(std::process::id()).to_le_bytes()[..4]);
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

impl Scanner {
    fn new() -> Self {
        Scanner { st: St::Normal, esc_pos: 0, osc: Vec::new(), cur: None, b_pos: None, prompt_seen: false, t0: None, next_id: 1, started: None, token: None, learn: false, pending_cmd: None, skip_nl: false }
    }

    fn with_token(token: String) -> Self {
        Scanner { token: Some(token), ..Scanner::new() }
    }

    /// For saved output, so that text a program printed cannot pass itself off as a command. `saved` is the session's
    /// secret from `run-*.token`. Without that file (older sessions) the first prompt's secret is used: the shell
    /// prints it before anything the user runs.
    fn for_history(saved: Option<String>) -> Self {
        match saved {
            Some(t) => Scanner::with_token(t),
            None => Scanner { learn: true, ..Scanner::new() },
        }
    }

    /// True when a marker (the bytes after `133;`) carries this session's token, or no token is required.
    fn marker_ok(&self, rest: &[u8]) -> bool {
        let Some(t) = &self.token else { return true };
        let fields: Vec<&[u8]> = rest.split(|&b| b == b';').collect();
        // A;TOKEN  B;TOKEN  C;TOKEN  D;EXIT;TOKEN  E;COMMAND;TOKEN
        let got = if matches!(rest.first(), Some(b'D') | Some(b'E')) { fields.get(2) } else { fields.get(1) };
        got.map_or(false, |g| *g == t.as_bytes())
    }

    fn feed(&mut self, chunk: &[u8], base: u64, emit: &mut impl FnMut(Block)) {
        for (i, &b) in chunk.iter().enumerate() {
            let pos = base + i as u64;
            match self.st {
                St::Normal => match b {
                    0x1b => {
                        self.st = St::Esc;
                        self.esc_pos = pos;
                    }
                    b'\n' => self.newline(pos),
                    0x20.. => self.skip_nl = false,
                    _ => {}
                },
                St::Csi => match b {
                    0x40..=0x7e => self.st = St::Normal,
                    0x1b => {
                        self.st = St::Esc;
                        self.esc_pos = pos;
                    }
                    b'\n' => self.newline(pos),
                    _ => {}
                },
                St::Esc => match b {
                    b'[' => self.st = St::Csi,
                    b']' => {
                        self.st = St::Osc;
                        self.osc.clear();
                    }
                    0x1b => self.esc_pos = pos,
                    _ => self.st = St::Normal,
                },
                St::Osc => match b {
                    0x07 => {
                        self.finish(pos + 1, emit);
                        self.st = St::Normal;
                    }
                    0x1b => self.st = St::OscEsc,
                    _ => {
                        if self.osc.len() < OSC_MAX {
                            self.osc.push(b);
                        }
                    }
                },
                St::OscEsc => match b {
                    b'\\' => {
                        self.finish(pos + 1, emit);
                        self.st = St::Normal;
                    }
                    // an OSC that never ended: this ESC starts a new sequence instead of swallowing it
                    b']' => {
                        self.esc_pos = pos - 1;
                        self.osc.clear();
                        self.st = St::Osc;
                    }
                    0x1b => self.esc_pos = pos,
                    _ => self.st = St::Normal,
                },
            }
        }
    }

    /// A newline in the output: counted, unless it is the one that only ends the typed line (see `skip_nl`).
    fn newline(&mut self, pos: u64) {
        let Some(c) = self.cur.as_mut() else { return };
        if !self.skip_nl {
            c.2 += 1;
            return;
        }
        self.skip_nl = false;
        c.1 = pos + 1;
        if let Some(s) = self.started.as_mut().filter(|s| s.0 == c.0) {
            s.2 = pos + 1;
        }
    }

    /// The newest command that started since the last call (None if no command started).
    fn take_started(&mut self) -> Option<(u32, u64, u64)> {
        self.started.take()
    }

    fn finish(&mut self, end_pos: u64, emit: &mut impl FnMut(Block)) {
        let Some(rest) = self.osc.strip_prefix(b"133;") else { return };
        if self.learn && rest.first() == Some(&b'A') {
            self.learn = false;
            self.token = rest.split(|&b| b == b';').nth(1).filter(|t| !t.is_empty()).map(|t| String::from_utf8_lossy(t).into_owned());
        }
        if !self.marker_ok(rest) {
            return;
        }
        match rest.first() {
            Some(b'A') => {
                self.prompt_seen = true;
                self.pending_cmd = None;
            }
            Some(b'E') => self.pending_cmd = rest.get(2..).map(|r| decode_cmd(r.split(|&b| b == b';').next().unwrap_or(&[]))).filter(|c| !c.is_empty()),
            Some(b'B') => self.b_pos = Some(end_pos),
            Some(b'C') => {
                // Several commands pasted at once: bash prints a C for each one but only one D at the end (no prompt in between).
                // They stay one block, with the whole pasted text as its command.
                if self.cur.is_some() && !self.prompt_seen {
                    // the reported text would be only the first of them: the echo of the whole paste is used instead
                    if let Some(c) = self.cur.as_mut() {
                        c.4 = None;
                    }
                    self.pending_cmd = None;
                    return;
                }
                self.prompt_seen = false;
                self.skip_nl = rest.split(|&b| b == b';').any(|f| f == b"nl");
                let cmd_start = self.b_pos.take().unwrap_or(end_pos);
                self.cur = Some((self.next_id, end_pos, 0, cmd_start, self.pending_cmd.take()));
                self.started = Some((self.next_id, cmd_start, end_pos));
                self.t0 = Some(Instant::now());
                self.next_id += 1;
            }
            Some(b'D') => {
                if let Some((id, start, lines, cmd_start, command)) = self.cur.take() {
                    // `D;EXIT` or `D;EXIT;TOKEN`
                    let exit = rest
                        .get(2..)
                        .and_then(|r| r.split(|&b| b == b';').next())
                        .and_then(|r| std::str::from_utf8(r).ok())
                        .and_then(|s| s.parse().ok());
                    let ms = self.t0.take().map_or(0, |t| t.elapsed().as_millis() as u64);
                    emit(Block { session: 0, id, cmd_start, start, end: self.esc_pos, lines, exit, ms, command, at: 0 });
                }
            }
            _ => {}
        }
    }
}

/// Longest OSC body the scanner keeps: room for `133;E;` with an escaped command of 2000 characters and the token.
const OSC_MAX: usize = 8192;

/// Undoes the shell scripts' escaping of a command (`%25` `%3B` `%0A` `%1B` `%07`, any `%XX` really); at most 2000 characters.
fn decode_cmd(r: &[u8]) -> String {
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(r.len());
    let mut i = 0;
    while i < r.len() {
        if r[i] == b'%' && i + 2 < r.len() {
            if let (Some(h), Some(l)) = (hex(r[i + 1]), hex(r[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(r[i]);
        i += 1;
    }
    let s = String::from_utf8_lossy(&out);
    s.chars().filter(|c| *c == '\n' || !c.is_control()).take(2000).collect::<String>().trim().to_string()
}

/// True when `systemd-run --user --scope` works here (checked once).
fn scope_works() -> bool {
    static OK: OnceLock<bool> = OnceLock::new();
    *OK.get_or_init(|| {
        cfg!(target_os = "linux")
            && std::process::Command::new("systemd-run")
                .args(["--user", "--scope", "--quiet", "--collect", "--", "true"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map_or(false, |s| s.success())
    })
}

/// Shells that get an integration script (see `shell_command`); only their markers count.
fn has_integration(shell: &str) -> bool {
    let name = Path::new(shell).file_name().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
    matches!(name.trim_end_matches(".exe"), "powershell" | "pwsh" | "bash" | "zsh")
}

/// Writes the integration script for known shells and returns the command to launch.
fn shell_command(shell: &str, dir: &Path, token: &str, scope: bool) -> Result<CommandBuilder, String> {
    let name = Path::new(shell).file_name().and_then(|s| s.to_str()).unwrap_or("");
    // In its own systemd scope the shell and everything it starts form a separate group for the system's memory killer,
    // so a runaway program is stopped alone instead of taking Digterm with it. systemd-run keeps the process id (it execs the shell).
    let mut cmd = if scope && scope_works() {
        let mut c = CommandBuilder::new("systemd-run");
        c.args(["--user", "--scope", "--quiet", "--collect", "--", shell]);
        c
    } else {
        CommandBuilder::new(shell)
    };
    cmd.env("TERM", "xterm-256color");
    let lower = name.to_ascii_lowercase();
    match lower.trim_end_matches(".exe") {
        "powershell" | "pwsh" => {
            // no banner; the integration goes in as an encoded command (no script file, so the execution policy is not involved)
            cmd.env("DIGTERM_MARK", token);
            cmd.args(["-NoLogo", "-NoExit", "-EncodedCommand", &utf16le_base64(include_str!("../shell/integration.ps1"))]);
        }
        "bash" => {
            cmd.env("DIGTERM_MARK", token); // read once by the script, which then removes it from the environment
            let rc = dir.join("integration.bash");
            fs::write(&rc, include_str!("../shell/integration.bash")).map_err(|e| e.to_string())?;
            cmd.arg("--rcfile");
            cmd.arg(&rc);
            cmd.arg("-i");
        }
        "zsh" => {
            cmd.env("DIGTERM_MARK", token);
            let zdir = dir.join("zsh");
            fs::create_dir_all(&zdir).map_err(|e| e.to_string())?;
            fs::write(zdir.join(".zshrc"), include_str!("../shell/integration.zsh"))
                .map_err(|e| e.to_string())?;
            fs::write(zdir.join(".zshenv"), include_str!("../shell/zshenv")).map_err(|e| e.to_string())?;
            let user = std::env::var("ZDOTDIR")
                .or_else(|_| std::env::var("HOME"))
                .unwrap_or_default();
            cmd.env("DT_USER_ZDOTDIR", user);
            cmd.env("ZDOTDIR", &zdir);
        }
        _ => {}
    }
    Ok(cmd)
}

/// The in-app self-test (menu): checks of the compiled backend on this very machine, the same logic the unit tests cover.
/// Returns (name, passed, detail). Written as plain conditions, not assert!, so a failure is reported instead of crashing.
#[tauri::command]
async fn backend_selftest(app: AppHandle) -> Vec<(String, bool, String)> {
    let mut out: Vec<(String, bool, String)> = Vec::new();
    let mut check = |name: &str, ok: bool, detail: String| out.push((name.to_string(), ok, if ok { String::new() } else { detail }));

    let data: Vec<u8> = [
        &b"\x1b]133;A;tok\x07$ \x1b]133;B;tok\x07echo a\r\n"[..],
        &b"\x1b]133;E;echo a%3B b;tok\x07\x1b]133;C;tok\x07a\n"[..],
        &b"\x1b]133;D;0;tok\x07"[..],
    ]
    .concat();
    let mut sc = Scanner::with_token("tok".into());
    let mut cmds: Vec<Option<String>> = Vec::new();
    sc.feed(&data, 0, &mut |b| cmds.push(b.command));
    check("scanner finds a command and the text the shell reported", cmds == vec![Some("echo a; b".to_string())], format!("{cmds:?}"));

    let mut forged = Scanner::with_token("tok".into());
    let mut n = 0;
    forged.feed(b"\x1b]133;C;bad\x07x\n\x1b]133;D;0;bad\x07", 0, &mut |_b| n += 1);
    check("scanner ignores markers with a wrong secret", n == 0, format!("{n} blocks"));

    check("decode_cmd turns %XX back into text", decode_cmd(b"a%3Bb") == "a;b" && decode_cmd(b"50%") == "50%", format!("{:?}", decode_cmd(b"a%3Bb")));
    check("strip_ansi removes colours and titles", strip_ansi(b"\x1b[1;31mred\x1b[0m \x1b]0;t\x07text") == "red text", format!("{:?}", strip_ansi(b"\x1b[1;31mred\x1b[0m \x1b]0;t\x07text")));
    check("has_word matches whole words only", has_word("build failed: x", "failed") && !has_word("errors found", "error"), String::new());
    check("PowerShell startup text is encoded correctly", utf16le_base64("a") == "YQA=" && utf16le_base64("abc") == "YQBiAGMA", utf16le_base64("a"));
    let (t1, t2) = (new_token(), new_token());
    check("session secrets are 24 random hex characters", t1.len() == 24 && t1 != t2 && t1.chars().all(|c| c.is_ascii_hexdigit()), t1);

    let dir = std::env::temp_dir().join(format!("digterm-selfcheck-{}", std::process::id()));
    let indexed = (|| -> Result<(), String> {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let p = dir.join("t.raw");
        let mut text = String::new();
        for i in 0..400_000 {
            text.push_str(&format!("line {i}\n"));
        }
        fs::write(&p, &text).map_err(|e| e.to_string())?;
        let starts = index_file(&p, 0, text.len() as u64)?;
        if starts.len() != 400_000 || starts.get(1) != 7 {
            return Err(format!("{} lines, second starts at {}", starts.len(), if starts.len() > 1 { starts.get(1) } else { 0 }));
        }
        Ok(())
    })();
    let _ = fs::remove_dir_all(&dir);
    check("line index across read chunks (400,000 lines)", indexed.is_ok(), indexed.err().unwrap_or_default());

    let writable = (|| -> Result<(), String> {
        let d = data_dir(&app)?;
        create_private_dir(&d).map_err(|e| e.to_string())?;
        let f = d.join("selftest.tmp");
        fs::write(&f, b"ok").map_err(|e| e.to_string())?;
        let back = fs::read(&f).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&f);
        if back == b"ok" { Ok(()) } else { Err("read back something else".into()) }
    })();
    check("the data folder can be written and read", writable.is_ok(), writable.err().unwrap_or_default());
    out
}

/// Base64 of the text as UTF-16LE: what PowerShell's -EncodedCommand expects.
fn utf16le_base64(s: &str) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = s.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let mut out = String::new();
    for ch in bytes.chunks(3) {
        let n = ((ch[0] as u32) << 16) | ((*ch.get(1).unwrap_or(&0) as u32) << 8) | (*ch.get(2).unwrap_or(&0) as u32);
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if ch.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if ch.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// The shell for a new terminal on Windows: PowerShell 7 if installed, else Windows PowerShell (`ls` works there, cmd.exe has no `ls`).
/// choice "cmd" gives the command prompt (no command blocks there).
fn windows_shell(choice: Option<&str>) -> String {
    if choice == Some("cmd") {
        return std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into());
    }
    let in_path = |name: &str| {
        std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join(name)).find(|f| f.is_file()))
    };
    in_path("pwsh.exe").map(|f| f.to_string_lossy().into_owned()).unwrap_or_else(|| "powershell.exe".into())
}

#[derive(Clone, Serialize)]
struct PtyExit {
    id: u32,
    code: i64,
    busy: bool,
    tail: String,
}

#[derive(Serialize)]
struct Spawned {
    id: u32,
    run_file: String,
    /// The folder asked for is not there, so the shell started in the home folder.
    cwd_missing: bool,
}

#[derive(Clone, Serialize)]
struct LinesEvent {
    id: u32,
    lines: u64,
}

/// Starts the user's shell on a PTY in `cwd` (falling back to home). Every byte is appended to a
/// run file on disk (raw, unmodified) and streamed to the frontend.
#[tauri::command]
fn pty_spawn(
    app: AppHandle,
    state: State<'_, AppState>,
    on_data: Channel<InvokeResponseBody>,
    rows: u16,
    cols: u16,
    cwd: Option<String>,
    temp: Option<bool>,
    scope: Option<bool>,
    shell: Option<String>,
    no_pager: Option<bool>,
) -> Result<Spawned, String> {
    let temp = temp.unwrap_or(false);
    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;

    let data_dir = data_dir(&app)?;
    let shell_dir = data_dir.join("shell");
    fs::create_dir_all(&shell_dir).map_err(|e| e.to_string())?;

    let shell = if cfg!(windows) { windows_shell(shell.as_deref()) } else { std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()) };
    let token = new_token();
    let mut cmd = shell_command(&shell, &shell_dir, &token, scope.unwrap_or(false))?;
    cmd.env("DIGTERM_COMMANDS", data_dir.join("mycommands.tsv"));
    if no_pager.unwrap_or(false) {
        // the "No pager" preference: programs that would open `less` print straight into the terminal
        for name in ["PAGER", "GIT_PAGER", "SYSTEMD_PAGER"] {
            cmd.env(name, "cat");
        }
    }
    let cwd_missing = cwd.as_deref().is_some_and(|d| !Path::new(d).is_dir());
    let start_dir = cwd.filter(|d| Path::new(d).is_dir()).or_else(home_dir);
    if let Some(dir) = start_dir {
        cmd.cwd(dir);
    }
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let pid = child.process_id();
    let killer = child.clone_killer();

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let (input, input_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        // Writing blocks while the shell is busy and the terminal's input buffer is full (a big paste).
        // Doing it here, off the UI thread and without holding the sessions lock, keeps the app responsive.
        for data in input_rx {
            if writer.write_all(&data).is_err() {
                break;
            }
            let _ = writer.flush();
        }
    });

    // a temporary tab keeps its output in tmp/<process id>/, which History never lists
    let runs_dir = if temp { data_dir.join("tmp").join(std::process::id().to_string()) } else { data_dir.join("runs") };
    create_private_dir(&data_dir).map_err(|e| e.to_string())?;
    create_private_dir(&runs_dir).map_err(|e| e.to_string())?;
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let path = runs_dir.join(format!("run-{ts}-{id}.raw"));
    let mut file = create_private(&path, true).map_err(|e| e.to_string())?;
    // The secret is kept next to the output so History can check it (the output holds it anyway, in every marker).
    // Empty for a shell without integration: then nothing it prints counts as a command.
    if let Ok(mut f) = create_private(&token_path(&path), true) {
        let _ = f.write_all(if has_integration(&shell) { token.as_bytes() } else { b"" });
    }

    let kept: Arc<Mutex<Option<PathBuf>>> = Arc::default();
    let kept_end = kept.clone();

    state.sessions.lock().unwrap().insert(
        id,
        Session { input, master: pair.master, run_path: path.clone(), pid, killer, temp, kept },
    );

    let path_for_end = path.clone();
    let mut times = fs::OpenOptions::new().create(true).append(true).open(times_path(&path)).ok(); // start time of each command, for History
    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        let mut offset: u64 = 0;
        let mut lines: u64 = 0;
        let mut scanner = Scanner::with_token(token);
        let mut last_emit = Instant::now();
        let mut tail: Vec<u8> = Vec::new(); // the last bytes of output, to explain why a shell ended
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = &buf[..n];
                    let _ = file.write_all(chunk);
                    tail.extend_from_slice(chunk);
                    if tail.len() > 4096 {
                        tail.drain(..tail.len() - 2048);
                    }
                    lines += chunk.iter().filter(|&&b| b == b'\n').count() as u64;
                    scanner.feed(chunk, offset, &mut |mut block| {
                        block.session = id;
                        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
                        block.at = now.saturating_sub(block.ms);
                        if let Some(t) = times.as_mut() {
                            let _ = writeln!(t, "{}\t{}", block.cmd_start, block.at);
                        }
                        let _ = app.emit("pty-block", block);
                    });
                    // reported after any finished block of this chunk, so a command that started and ended inside
                    // one chunk reaches the window as "finished" first and its late "started" note is ignored there
                    if let Some((bid, cmd_start, start)) = scanner.take_started() {
                        let command = scanner.cur.as_ref().filter(|c| c.0 == bid).and_then(|c| c.4.clone());
                        let _ = app.emit("pty-block-start", BlockStart { session: id, id: bid, cmd_start, start, command });
                    }
                    offset += n as u64;
                    if on_data.send(InvokeResponseBody::Raw(chunk.to_vec())).is_err() {
                        break;
                    }
                    if last_emit.elapsed() >= Duration::from_millis(100) {
                        let _ = app.emit("pty-lines", LinesEvent { id, lines });
                        last_emit = Instant::now();
                    }
                }
            }
        }
        let _ = file.flush();
        let _ = app.emit("pty-lines", LinesEvent { id, lines });
        let code = child.wait().map(|st| st.exit_code() as i64).unwrap_or(-1);
        // the shell ended in the middle of a command, unless that command was `exit` / `logout` typed on purpose
        let busy = match scanner.cur {
            Some((_, start, _, cmd_start, ref cmd)) => {
                !is_deliberate_exit(&cmd.clone().unwrap_or_else(|| read_range(&path_for_end, cmd_start, start)))
            }
            None => false,
        };
        let text = strip_ansi(&tail);
        let text: String = text.lines().rev().take(6).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
        // written for temporary terminals too (deleted with them), so that keeping one afterwards keeps this as well
        if busy || code >= 128 {
            let kept = kept_end.lock().unwrap(); // held while writing, so `pty_keep` cannot run in between
            let _ = fs::write(end_path(kept.as_ref().unwrap_or(&path_for_end)), format!("{code}\n{}\n{text}", u8::from(busy)));
        }
        let _ = app.emit("pty-exit", PtyExit { id, code, busy, tail: text });
    });

    Ok(Spawned { id, run_file: path.to_string_lossy().into_owned(), cwd_missing })
}

/// Gives a temporary terminal's saved files a second name in `runs`. A hard link, not a move: the shell goes on writing
/// into the same file and open viewers keep working. The first name disappears with the temporary folder.
fn keep_files(run: &Path, runs: &Path) -> Result<PathBuf, String> {
    let to = runs.join(run.file_name().ok_or("no file name")?);
    fs::hard_link(run, &to).map_err(|e| format!("Could not keep the output: {e}"))?;
    for (from, dest) in [(times_path(run), times_path(&to)), (end_path(run), end_path(&to)), (token_path(run), token_path(&to))] {
        if from.is_file() {
            let _ = fs::hard_link(from, dest);
        }
    }
    Ok(to)
}

/// Turns a temporary terminal into a normal one: everything it has printed, and will print, is part of History.
#[tauri::command]
fn pty_keep(app: AppHandle, state: State<'_, AppState>, id: u32) -> Result<String, String> {
    let mut guard = state.sessions.lock().unwrap();
    let session = guard.get_mut(&id).ok_or("no session")?;
    if session.temp {
        let runs = data_dir(&app)?.join("runs");
        create_private_dir(&runs).map_err(|e| e.to_string())?;
        let mut kept = session.kept.lock().unwrap();
        let new = keep_files(&session.run_path, &runs)?;
        *kept = Some(new.clone());
        drop(kept);
        session.run_path = new;
        session.temp = false;
    }
    Ok(session.run_path.to_string_lossy().into_owned())
}

#[tauri::command]
fn pty_write(state: State<'_, AppState>, id: u32, data: String) -> Result<(), String> {
    let guard = state.sessions.lock().unwrap();
    let session = guard.get(&id).ok_or("no session")?;
    session.input.send(data.into_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
fn pty_resize(state: State<'_, AppState>, id: u32, rows: u16, cols: u16) -> Result<(), String> {
    let guard = state.sessions.lock().unwrap();
    let session = guard.get(&id).ok_or("no session")?;
    session
        .master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}

/// The tools to try, in order, for listing the files in an archive (names, sizes; nothing is unpacked).
fn archive_tools(path: &str) -> Vec<(&'static str, Vec<&'static str>)> {
    let lower = path.to_lowercase();
    if lower.ends_with(".zip") || lower.ends_with(".jar") || lower.ends_with(".whl") {
        vec![("bsdtar", vec!["-tvf"]), ("unzip", vec!["-l"]), ("7z", vec!["l"]), ("tar", vec!["-tvf"])]
    } else if lower.ends_with(".7z") {
        vec![("7z", vec!["l"]), ("bsdtar", vec!["-tvf"]), ("tar", vec!["-tvf"])]
    } else {
        vec![("tar", vec!["-tvf"]), ("bsdtar", vec!["-tvf"])]
    }
}

/// Lists what is inside an archive file as text (like `ls`). Only reads: nothing is extracted.
#[tauri::command]
async fn list_archive(path: String) -> Result<String, String> {
    if !Path::new(&path).is_file() {
        return Err("That file does not exist".into());
    }
    let mut tried = Vec::new();
    for (tool, args) in archive_tools(&path) {
        let mut cmd = std::process::Command::new(tool);
        cmd.args(&args).arg(&path).stdin(std::process::Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        match cmd.output() {
            Ok(o) if o.status.success() && !o.stdout.is_empty() => {
                let mut text = String::from_utf8_lossy(&o.stdout[..o.stdout.len().min(8 << 20)]).into_owned();
                text.retain(|c| !c.is_control() || c == '\n' || c == '\t'); // file names could hold escape codes
                return Ok(text);
            }
            _ => tried.push(tool),
        }
    }
    Err(format!("Could not list this archive (tried {}). Install tar, unzip or 7z.", tried.join(", ")))
}

/// Largest saved file that is checked for "no commands" (bigger ones are never dropped).
const EMPTY_CHECK_MAX: u64 = 64 * 1024;

/// True when the file is small and holds no finished or started command, so deleting it loses nothing.
/// Any read problem counts as "not empty".
fn run_is_empty(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else { return false };
    if meta.len() > EMPTY_CHECK_MAX {
        return false;
    }
    let Ok(data) = fs::read(path) else { return false };
    let mut scanner = Scanner::new();
    let mut any = false;
    scanner.feed(&data, 0, &mut |_| any = true);
    // a started command (C marker) counts even if it never finished; prompt markers (A, B) do not
    !any && !data.windows(5).any(|w| w == b"133;C")
}

/// Set when started with `--isolated`: all data (history, saved tabs, runs) lives in a temporary folder
/// that is removed when the app exits, so nothing is read from or left in the normal data folder.
static ISOLATED: OnceLock<PathBuf> = OnceLock::new();

/// The folder for runs, layout and cache: the normal app data folder, or the temporary one when isolated.
fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(p) = ISOLATED.get() {
        return Ok(p.clone());
    }
    app.path().app_data_dir().map_err(|e| e.to_string())
}

#[tauri::command]
fn is_isolated() -> bool {
    ISOLATED.get().is_some()
}

/// Opens another Digterm window that starts from scratch and saves nothing.
#[tauri::command]
fn open_isolated() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = std::process::Command::new(exe);
    cmd.arg("--isolated");
    spawn_detached(cmd)
}

/// Removes the output of temporary tabs left by earlier runs that ended without closing them.
/// Folders of processes that are still running (other windows) are kept.
#[tauri::command]
fn clear_temp(app: AppHandle) {
    let Ok(dir) = data_dir(&app) else { return };
    let Ok(rd) = fs::read_dir(dir.join("tmp")) else { return };
    let me = std::process::id().to_string();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name == me {
            continue;
        }
        #[cfg(target_os = "linux")]
        let stale = !Path::new("/proc").join(&name).exists();
        #[cfg(not(target_os = "linux"))]
        let stale = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).map_or(false, |d| d.as_secs() > 86400);
        if stale {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

/// Deletes what this process keeps only for the moment: the isolated folder, or the temporary tabs' output.
fn cleanup_on_exit(app: &AppHandle) {
    if let Some(p) = ISOLATED.get() {
        let _ = fs::remove_dir_all(p);
    } else if let Ok(dir) = data_dir(app) {
        let _ = fs::remove_dir_all(dir.join("tmp").join(std::process::id().to_string()));
    }
    // text piped in with `cmd | digterm -` (can be large, and may sit in a RAM-backed folder)
    if let Some(p) = STARTUP.get() {
        if p.file_name().and_then(|n| n.to_str()).map_or(false, |n| n.starts_with("digterm-pipe-")) {
            let _ = fs::remove_file(p);
        }
    }
}

/// Isolated folders of windows that ended without cleaning up (a crash) are removed at start.
#[cfg(target_os = "linux")]
fn sweep_isolated() {
    let Ok(rd) = fs::read_dir(std::env::temp_dir()) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if let Some(pid) = name.strip_prefix("digterm-isolated-") {
            if pid.chars().all(|c| c.is_ascii_digit()) && !Path::new("/proc").join(pid).exists() {
                let _ = fs::remove_dir_all(e.path());
            }
        }
    }
}

/// Ends a session: kills its shell and forgets it. The run file stays on disk,
/// unless no command was ever run in it (then it would only clutter History).
#[tauri::command]
fn pty_close(state: State<'_, AppState>, id: u32) {
    if let Some(mut session) = state.sessions.lock().unwrap().remove(&id) {
        let _ = session.killer.kill();
        if session.temp || run_is_empty(&session.run_path) {
            let _ = fs::remove_file(&session.run_path);
            remove_sidecars(&session.run_path);
        }
    }
}

/// Deletes saved files of earlier sessions in which no command was ever run (at start-up).
/// Only plain files older than 10 minutes and not used by a session of this app. Returns how many.
#[tauri::command]
async fn drop_empty_runs(app: AppHandle, state: State<'_, AppState>) -> Result<u64, String> {
    let live: Vec<PathBuf> = state.sessions.lock().unwrap().values().map(|s| s.run_path.clone()).collect();
    let mut n = 0;
    for (p, _size, age) in run_files(&app)? {
        let plain = p.extension().map_or(false, |e| e == "raw");
        if plain && age >= 600 && !live.contains(&p) && run_is_empty(&p) && fs::remove_file(&p).is_ok() && { remove_sidecars(&p); true } {
            n += 1;
        }
    }
    Ok(n)
}

/// The shell's current working directory (Linux only for now).
#[tauri::command]
fn pty_cwd(state: State<'_, AppState>, id: u32) -> Option<String> {
    let pid = state.sessions.lock().unwrap().get(&id)?.pid?;
    #[cfg(target_os = "linux")]
    {
        return fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p| p.to_string_lossy().into_owned());
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

/// Parent pid and command name from the text of /proc/<pid>/stat (the name sits in parentheses and may contain spaces).
#[cfg(any(target_os = "linux", test))]
fn parse_stat(s: &str) -> Option<(u32, String)> {
    let open = s.find('(')?;
    let close = s.rfind(')')?;
    let ppid = s.get(close + 1..)?.split_whitespace().nth(1)?.parse().ok()?;
    Some((ppid, s.get(open + 1..close)?.to_string()))
}

/// Every process in /proc (pid -> parent, name) and the shell's tree: the shell itself first, then all its descendants (Linux only).
#[cfg(target_os = "linux")]
fn process_tree(pid: u32) -> (HashMap<u32, (u32, String)>, Vec<u32>) {
    let mut all: HashMap<u32, (u32, String)> = HashMap::new();
    if let Ok(rd) = fs::read_dir("/proc") {
        for e in rd.flatten() {
            if let Some(n) = e.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) {
                if let Some(x) = fs::read_to_string(format!("/proc/{n}/stat")).ok().and_then(|t| parse_stat(&t)) {
                    all.insert(n, x);
                }
            }
        }
    }
    let mut mine = vec![pid];
    let mut i = 0;
    while i < mine.len() {
        let cur = mine[i];
        i += 1;
        for (k, (pp, _)) in &all {
            if *pp == cur && !mine.contains(k) {
                mine.push(*k);
            }
        }
    }
    (all, mine)
}

/// Stops the programs running in a terminal, never the shell itself: `force` sends SIGKILL, otherwise SIGTERM.
/// For a program that ignores Ctrl+C. Linux and macOS only for now.
#[tauri::command(async)]
fn pty_kill(state: State<'_, AppState>, id: u32, force: bool) -> Result<u32, String> {
    let pid = state.sessions.lock().unwrap().get(&id).and_then(|s| s.pid).ok_or("no such terminal")?;
    #[cfg(target_os = "linux")]
    {
        let (_, mine) = process_tree(pid);
        let victims: Vec<String> = mine.into_iter().skip(1).map(|p| p.to_string()).collect();
        if victims.is_empty() {
            return Ok(0);
        }
        let sig = if force { "-KILL" } else { "-TERM" };
        let ok = std::process::Command::new("kill").arg(sig).args(&victims).status().map_err(|e| e.to_string())?;
        let _ = ok;
        return Ok(victims.len() as u32);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (pid, force);
        Err("Stopping programs from the list is only available on Linux for now. Use Ctrl+C or close the tab.".into())
    }
}

#[derive(Serialize, Default)]
struct Usage {
    /// Resident memory of everything the shell started (kB), the number of those processes, and the biggest one.
    mem_kb: u64,
    procs: u32,
    top_name: String,
    top_kb: u64,
}

/// Memory used by the programs running inside a terminal (Linux only): the shell's child processes, all levels.
#[tauri::command(async)]
fn pty_usage(state: State<'_, AppState>, id: u32) -> Usage {
    let pid = match state.sessions.lock().unwrap().get(&id).and_then(|s| s.pid) {
        Some(p) => p,
        None => return Usage::default(),
    };
    #[cfg(target_os = "linux")]
    {
        let (all, mine) = process_tree(pid);
        let mut u = Usage::default();
        for k in mine.into_iter().skip(1) {
            let kb = fs::read_to_string(format!("/proc/{k}/status")).ok().and_then(|t| {
                t.lines().find(|l| l.starts_with("VmRSS:")).and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok())
            }).unwrap_or(0);
            u.mem_kb += kb;
            u.procs += 1;
            if kb >= u.top_kb {
                u.top_kb = kb;
                u.top_name = all.get(&k).map(|x| x.1.clone()).unwrap_or_default();
            }
        }
        return u;
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        Usage::default()
    }
}

#[derive(Serialize)]
struct PathInfo {
    /// "dir", "text" (a file that looks like text), "file" (anything else) or "" (does not exist).
    kind: &'static str,
    /// Absolute path when it exists.
    path: String,
    /// A text file that is safe to print with `cat`: no escape, bell, shift-in/out or other control characters
    /// that would leave the terminal in a broken state.
    safe: bool,
    /// A file with the executable permission (always false on Windows).
    exec: bool,
}

/// True when the start of the file has no NUL bytes and is valid UTF-8 (a cut-off last character is fine).
fn looks_like_text(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else { return false };
    let mut buf = [0u8; 4096];
    let n = f.read(&mut buf).unwrap_or(0);
    if buf[..n].contains(&0) {
        return false;
    }
    match std::str::from_utf8(&buf[..n]) {
        Ok(_) => true,
        Err(e) => e.error_len().is_none(),
    }
}

/// True when none of the bytes would change a terminal's state if printed: only tab, newline and carriage return
/// among the control characters, no DEL and no C1 controls (UTF-8 encoded U+0080..U+009F).
fn terminal_safe_bytes(b: &[u8]) -> bool {
    if b.iter().any(|&c| (c < 0x20 && !matches!(c, b'\t' | b'\n' | b'\r')) || c == 0x7f) {
        return false;
    }
    !b.windows(2).any(|w| w[0] == 0xC2 && (0x80..=0x9F).contains(&w[1]))
}

/// Checks the first 256 KiB of a file with `terminal_safe_bytes`.
fn is_terminal_safe(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else { return false };
    let mut buf = vec![0u8; 256 * 1024];
    let n = f.read(&mut buf).unwrap_or(0);
    terminal_safe_bytes(&buf[..n])
}

/// Looks up words from the terminal output: what each one is on disk. Relative names are looked up
/// in `cwd`, `~` is the home folder.
#[tauri::command(async)]
fn path_info(cwd: Option<String>, names: Vec<String>) -> Vec<PathInfo> {
    let home = home_dir();
    let none = || PathInfo { kind: "", path: String::new(), safe: false, exec: false };
    names
        .iter()
        .take(256)
        .map(|n| {
            let path = if n == "~" || n.starts_with("~/") {
                match &home {
                    Some(h) => PathBuf::from(h).join(n.trim_start_matches('~').trim_start_matches('/')),
                    None => return none(),
                }
            } else {
                PathBuf::from(n)
            };
            let full = if path.is_absolute() {
                path
            } else {
                match &cwd {
                    Some(c) => Path::new(c).join(path),
                    None => return none(),
                }
            };
            let mut safe = false;
            #[cfg_attr(not(unix), allow(unused_mut))]
            let mut exec = false;
            let kind = if full.is_dir() {
                "dir"
            } else if full.is_file() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    exec = fs::metadata(&full).map_or(false, |m| m.permissions().mode() & 0o111 != 0);
                }
                if looks_like_text(&full) {
                    safe = is_terminal_safe(&full);
                    "text"
                } else {
                    "file"
                }
            } else {
                return none();
            };
            let full = fs::canonicalize(&full).unwrap_or(full);
            let shown = full.to_string_lossy().into_owned();
            // a real name with control characters (Ctrl+C, Enter...) would act as keystrokes if typed into the shell
            if shown.chars().any(|c| c.is_control()) {
                return none();
            }
            PathInfo { kind, path: shown, safe, exec }
        })
        .collect()
}

/// Starts a command without waiting for it and reaps it in the background.
fn spawn_detached(mut cmd: std::process::Command) -> Result<(), String> {
    let mut child = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Could not start the system opener: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait(); // so it does not stay a zombie
    });
    Ok(())
}

/// True for files that the system would run rather than show (programs, scripts, shortcuts, installers).
/// Opening one from a name in the output could start something the user only meant to look at.
fn is_runnable(path: &Path) -> bool {
    const RUNNABLE: &[&str] = &[
        "exe", "com", "bat", "cmd", "msi", "msc", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "scr", "pif", "hta",
        "reg", "lnk", "cpl", "jar", "dll", "sh", "desktop", "appimage", "run", "command", "app", "pkg", "workflow",
    ];
    path.extension().and_then(|e| e.to_str()).map_or(false, |e| RUNNABLE.contains(&e.to_ascii_lowercase().as_str()))
}

/// Opens a file or folder with the system's default application.
#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err("That path no longer exists.".into());
    }
    if is_runnable(Path::new(&path)) {
        return Err("That file is a program or script, so it is not opened from here. Use \"Show in file manager\" instead.".into());
    }
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = std::process::Command::new("explorer"); // no shell, so characters in the name are not interpreted
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(&path);
    spawn_detached(cmd)
}

/// Opens an http(s) link in the default browser. Anything else is refused.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Only http and https links can be opened.".into());
    }
    open_default(&url)
}

/// Opens a `mailto:` link in the default email app (used by the feedback window). Anything else is refused.
#[tauri::command]
fn open_mailto(url: String) -> Result<(), String> {
    if !url.starts_with("mailto:") {
        return Err("Only mailto links can be opened here.".into());
    }
    open_default(&url)
}

fn open_default(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(url);
    spawn_detached(cmd)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn os_release_name(text: &str) -> Option<String> {
    text.lines()
        .find_map(|l| l.strip_prefix("PRETTY_NAME="))
        .map(|v| v.trim().trim_matches('"').to_string())
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn cpu_model(text: &str) -> Option<String> {
    text.lines().find(|l| l.starts_with("model name")).and_then(|l| l.split_once(':')).map(|(_, v)| v.trim().to_string())
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn mem_total(text: &str) -> Option<String> {
    let kb: u64 = text.lines().find_map(|l| l.strip_prefix("MemTotal:"))?.trim().trim_end_matches("kB").trim().parse().ok()?;
    Some(format!("{:.1} GB", kb as f64 / 1_048_576.0))
}

/// Graphics adapters from `lspci` output (one line per device); the bus address and revision are dropped.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn gpu_names(text: &str) -> Vec<String> {
    text.lines()
        .filter(|l| ["VGA compatible controller", "3D controller", "Display controller"].iter().any(|c| l.contains(c)))
        .filter_map(|l| l.split_once(": ").map(|(_, name)| name))
        .map(|name| name.split(" (rev").next().unwrap_or(name).trim().to_string())
        .collect()
}

/// Runs a program and returns its trimmed output; empty on any failure. No console window flashes on Windows.
fn run_text(program: &str, args: &[&str]) -> String {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

/// "Chipset Model: Apple M1" lines from macOS `system_profiler SPDisplaysDataType`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn chipset_models(text: &str) -> Vec<String> {
    text.lines()
        .filter(|l| l.contains("Chipset Model"))
        .filter_map(|l| l.split_once(':').map(|(_, v)| v.trim().to_string()))
        .collect()
}

/// PCI ids of the display adapters, for Linux systems without `lspci`.
#[cfg(target_os = "linux")]
fn gpu_ids_from_sysfs() -> Vec<String> {
    let mut cards: Vec<String> = fs::read_dir("/sys/class/drm")
        .map(|rd| {
            rd.flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .filter(|n| n.len() > 4 && n.starts_with("card") && n[4..].chars().all(|c| c.is_ascii_digit()))
                .collect()
        })
        .unwrap_or_default();
    cards.sort();
    let mut out = Vec::new();
    for c in cards {
        let id = |f: &str| fs::read_to_string(format!("/sys/class/drm/{c}/device/{f}")).unwrap_or_default().trim().trim_start_matches("0x").to_string();
        let (vendor, device) = (id("vendor"), id("device"));
        if !vendor.is_empty() && !device.is_empty() {
            out.push(format!("PCI {vendor}:{device}"));
        }
    }
    out
}

// Paste from the right-click menu: WebKit refuses navigator.clipboard.readText(). Async, so it runs off the main
// thread: when the clipboard is our own window's, the main loop has to be free to answer.
#[tauri::command]
async fn clipboard_read() -> Result<String, String> {
    match arboard::Clipboard::new().and_then(|mut c| c.get_text()) {
        Ok(text) => Ok(text),
        Err(arboard::Error::ContentNotAvailable) => Ok(String::new()), // empty, or not text
        Err(e) => Err(e.to_string()),
    }
}

/// What the feedback window offers to include, shown to the user before anything is sent: system and version,
/// CPU, graphics card, memory and architecture. No host name, user name, serial numbers, addresses or paths.
#[tauri::command]
async fn system_info() -> Vec<(String, String)> {
    let unknown = |s: String| if s.is_empty() { "unknown".to_string() } else { s };
    #[cfg(target_os = "linux")]
    let (os, cpu, gpu, ram) = {
        let read = |p: &str| fs::read_to_string(p).unwrap_or_default();
        let os = os_release_name(&read("/etc/os-release")).unwrap_or_else(|| "Linux".into());
        let mut gpus = gpu_names(&run_text("lspci", &[]));
        if gpus.is_empty() {
            gpus = gpu_ids_from_sysfs();
        }
        (
            format!("{os}, kernel {}", read("/proc/sys/kernel/osrelease").trim()),
            cpu_model(&read("/proc/cpuinfo")).unwrap_or_default(),
            gpus.join("; "),
            mem_total(&read("/proc/meminfo")).unwrap_or_default(),
        )
    };
    #[cfg(target_os = "macos")]
    let (os, cpu, gpu, ram) = {
        let bytes: f64 = run_text("sysctl", &["-n", "hw.memsize"]).parse().unwrap_or(0.0);
        (
            format!("{} {}", run_text("sw_vers", &["-productName"]), run_text("sw_vers", &["-productVersion"])).trim().to_string(),
            run_text("sysctl", &["-n", "machdep.cpu.brand_string"]),
            chipset_models(&run_text("system_profiler", &["SPDisplaysDataType"])).join("; "),
            if bytes > 0.0 { format!("{:.1} GB", bytes / 1_073_741_824.0) } else { String::new() },
        )
    };
    #[cfg(target_os = "windows")]
    let (os, cpu, gpu, ram) = {
        let ps = |script: &str| run_text("powershell", &["-NoProfile", "-Command", script]);
        (
            ps("(Get-CimInstance Win32_OperatingSystem | ForEach-Object { $_.Caption + ' ' + $_.Version })"),
            ps("(Get-CimInstance Win32_Processor | Select-Object -First 1).Name"),
            ps("(Get-CimInstance Win32_VideoController).Name").lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("; "),
            {
                let gb = ps("[math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1)");
                if gb.is_empty() { gb } else { format!("{gb} GB") }
            },
        )
    };
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    let (os, cpu, gpu, ram) = (std::env::consts::OS.to_string(), String::new(), String::new(), String::new());
    vec![
        ("OS".to_string(), unknown(os)),
        ("Architecture".to_string(), std::env::consts::ARCH.to_string()),
        ("CPU".to_string(), unknown(cpu)),
        ("CPU cores".to_string(), std::thread::available_parallelism().map(|n| n.get().to_string()).unwrap_or_else(|_| "unknown".into())),
        ("GPU".to_string(), unknown(gpu)),
        ("RAM".to_string(), unknown(ram)),
    ]
}

/// Largest file the viewer's Edit mode will load (the whole text goes into an editor box).
const MAX_EDIT_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Serialize)]
struct TextFile {
    text: String,
    /// Size and modification time when it was read; `write_text_file` refuses to save if they changed.
    stamp: String,
}

fn file_stamp(meta: &fs::Metadata) -> String {
    let nanos = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
    format!("{}-{}", meta.len(), nanos)
}

fn read_text_limited(path: &Path, max: u64) -> Result<TextFile, String> {
    let meta = fs::metadata(path).map_err(|e| format!("Could not open the file: {e}"))?;
    if !meta.is_file() {
        return Err("This is not a regular file.".into());
    }
    if meta.len() > max {
        return Err(format!("The file is larger than {} MB, too big to edit here.", max / 1024 / 1024));
    }
    let bytes = fs::read(path).map_err(|e| format!("Could not read the file: {e}"))?;
    let text = String::from_utf8(bytes).map_err(|_| "The file is not valid UTF-8 text, so it cannot be edited here.".to_string())?;
    Ok(TextFile { text, stamp: file_stamp(&meta) })
}

/// Saves through a temporary file in the same folder and a rename, so a crash never leaves half a file.
/// Refuses when the file changed on disk since `stamp` was taken. Returns the new stamp.
fn write_text_checked(path: &Path, text: &str, stamp: &str) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("Could not open the file: {e}"))?;
    if file_stamp(&meta) != stamp {
        return Err("The file changed on disk since you opened it, so nothing was saved. Copy your text, close the viewer and open the file again.".into());
    }
    let dir = path.parent().ok_or("The file has no folder.")?;
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    let tmp = dir.join(format!(".digterm-save-{}-{nanos}.tmp", std::process::id()));
    // create_new: never write through a file or link that already has this name
    let result = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut f| f.write_all(text.as_bytes()))
        .and_then(|_| fs::set_permissions(&tmp, meta.permissions()))
        .and_then(|_| fs::rename(&tmp, path));
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not save the file: {e}"));
    }
    Ok(file_stamp(&fs::metadata(path).map_err(|e| e.to_string())?))
}

/// Reads a small text file for the viewer's Edit mode.
#[tauri::command]
async fn read_text_file(path: String) -> Result<TextFile, String> {
    read_text_limited(Path::new(&path), MAX_EDIT_BYTES)
}

/// Writes the edited text back (only when the file is unchanged since it was read). Returns the new stamp.
#[tauri::command]
async fn write_text_file(path: String, text: String, stamp: String) -> Result<String, String> {
    write_text_checked(Path::new(&path), &text, &stamp)
}

/// Your own commands ("name<TAB>command" lines), read by the shell integration when a command is not found.
#[tauri::command]
fn save_commands(app: AppHandle, text: String) -> Result<(), String> {
    if text.len() > 256 * 1024 {
        return Err("too many commands".into());
    }
    let dir = data_dir(&app)?;
    create_private_dir(&dir).map_err(|e| e.to_string())?;
    create_private(&dir.join("mycommands.tsv"), false)
        .and_then(|mut f| f.write_all(text.as_bytes()))
        .map_err(|e| e.to_string())
}

/// The last self-test report, in the app data folder. Returns where it was written.
#[tauri::command]
fn save_report(app: AppHandle, text: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    create_private_dir(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("selftest-report.txt");
    create_private(&path, false)
        .and_then(|mut f| f.write_all(text.as_bytes()))
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
fn save_layout(app: AppHandle, json: String) -> Result<(), String> {
    let dir = data_dir(&app)?;
    create_private_dir(&dir).map_err(|e| e.to_string())?;
    write_layout(&dir, &json).map_err(|e| e.to_string())
}

/// Writes a new file and swaps it in, so a crash or a full disk never leaves half a layout. The one before it is
/// kept as layout.json.bak.
fn write_layout(dir: &Path, json: &str) -> std::io::Result<()> {
    let path = dir.join("layout.json");
    let new = dir.join(format!("layout.json.{}.tmp", std::process::id())); // two windows can save at once
    let written = create_private(&new, false).and_then(|mut f| {
        f.write_all(json.as_bytes())?;
        f.sync_all()
    });
    if let Err(e) = written {
        let _ = fs::remove_file(&new);
        return Err(e);
    }
    if let Ok(old) = fs::read_to_string(&path) {
        if old.trim_end().ends_with('}') {
            // a damaged file does not replace the backup; a backup that cannot be written does not stop the save
            let _ = create_private(&dir.join("layout.json.bak"), false).and_then(|mut f| f.write_all(old.as_bytes()));
        }
    }
    fs::rename(&new, &path)
}

/// The saved layout and then its backup, those that exist. The window uses the first one it can read.
fn read_layouts(dir: &Path) -> Vec<String> {
    ["layout.json", "layout.json.bak"].iter().filter_map(|name| fs::read_to_string(dir.join(name)).ok()).collect()
}

#[tauri::command]
fn load_layout(app: AppHandle) -> Result<Vec<String>, String> {
    Ok(read_layouts(&data_dir(&app)?))
}

/// A file only the current user can read (mode 0600 on Unix). `new` refuses to reuse an existing name.
fn create_private(path: &Path, new: bool) -> std::io::Result<File> {
    let mut o = fs::OpenOptions::new();
    o.write(true);
    if new {
        o.create_new(true);
    } else {
        o.create(true).truncate(true);
    }
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(path)
}

/// A folder only the current user can enter (mode 0700 on Unix).
fn create_private_dir(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    Ok(())
}

/// True for the name of a saved output file: `run-*.raw`, or `run-*.raw.gz` once it has been compressed.
/// Up to 4 KB of a saved file from `from` to `to` as text with escape codes removed (empty when it cannot be read).
fn read_range(path: &Path, from: u64, to: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = File::open(path) else { return String::new() };
    if f.seek(SeekFrom::Start(from)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    let _ = f.take(to.saturating_sub(from).min(4096)).read_to_end(&mut buf);
    strip_ansi(&buf)
}

/// True when a command line is `exit` or `logout` (with or without a status): leaving on purpose is not a crash.
fn is_deliberate_exit(cmd: &str) -> bool {
    let c = cmd.trim();
    ["exit", "logout"].iter().any(|w| c.strip_prefix(w).map_or(false, |r| r.is_empty() || r.starts_with(char::is_whitespace) || r.starts_with(';')))
}

/// Note kept next to a saved session when its shell ended: `run-*.end` (exit code, whether a command was running, the last output).
fn end_path(run: &Path) -> PathBuf {
    let name = run.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let stem = name.strip_suffix(".raw.gz").or_else(|| name.strip_suffix(".raw")).unwrap_or(&name).to_string();
    run.with_file_name(format!("{stem}.end"))
}

/// Start times of the commands of a saved session: `run-*.times`, one line per command: `cmd_start<TAB>unix milliseconds`.
fn times_path(run: &Path) -> PathBuf {
    end_path(run).with_extension("times")
}

/// The marker secret of a saved session: `run-*.token` (see `Scanner::for_history`).
fn token_path(run: &Path) -> PathBuf {
    end_path(run).with_extension("token")
}

fn read_times(run: &Path) -> HashMap<u64, u64> {
    let mut m = HashMap::new();
    if let Ok(t) = fs::read_to_string(times_path(run)) {
        for line in t.lines() {
            let mut it = line.split('\t');
            if let (Some(a), Some(b)) = (it.next().and_then(|x| x.parse().ok()), it.next().and_then(|x| x.parse().ok())) {
                m.insert(a, b);
            }
        }
    }
    m
}

/// Deletes the small files kept next to a saved session (the end note, the start times and the marker secret).
fn remove_sidecars(run: &Path) {
    let _ = fs::remove_file(end_path(run));
    let _ = fs::remove_file(times_path(run));
    let _ = fs::remove_file(token_path(run));
}

/// Short text for History when the shell did not end quietly: (summary, last output). None for a normal exit.
fn read_end(run: &Path) -> Option<(String, String)> {
    let t = fs::read_to_string(end_path(run)).ok()?;
    let mut it = t.splitn(3, '\n');
    let code: i64 = it.next()?.trim().parse().ok()?;
    let busy = it.next()?.trim() == "1";
    let tail = it.next().unwrap_or("").trim().to_string();
    if !busy && code < 128 {
        return None; // an exit at the prompt is normal, even with the last command's error code (bash exit) 
    }
    let what = if busy { " while a command was running" } else { "" };
    Some((format!("shell ended with code {code}{what}"), tail))
}

fn is_run_name(name: &str) -> bool {
    name.starts_with("run-") && (name.ends_with(".raw") || name.ends_with(".raw.gz"))
}

/// Saved output files (`run-*.raw` and `run-*.raw.gz`) as (path, size, age in seconds).
fn run_files(app: &AppHandle) -> Result<Vec<(PathBuf, u64, u64)>, String> {
    let dir = data_dir(&app)?.join("runs");
    let Ok(rd) = fs::read_dir(dir) else { return Ok(Vec::new()) };
    let now = SystemTime::now();
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !is_run_name(&name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let age = meta.modified().ok().and_then(|m| now.duration_since(m).ok()).map_or(0, |d| d.as_secs());
        out.push((path, meta.len(), age));
    }
    Ok(out)
}

/// How many saved output files there are and their total size in bytes.
#[tauri::command]
fn runs_usage(app: AppHandle) -> Result<(u64, u64), String> {
    let files = run_files(&app)?;
    Ok((files.len() as u64, files.iter().map(|f| f.1).sum()))
}

/// Deletes saved output files not modified for `days` days (0 = all of them). Files of open
/// terminals are never touched. Returns (files deleted, bytes freed).
#[tauri::command]
fn cleanup_runs(app: AppHandle, state: State<'_, AppState>, days: u64) -> Result<(u64, u64), String> {
    let live: Vec<PathBuf> = state.sessions.lock().unwrap().values().map(|s| s.run_path.clone()).collect();
    let limit = days.saturating_mul(86_400);
    let (mut n, mut bytes) = (0u64, 0u64);
    for (path, size, age) in run_files(&app)? {
        if live.contains(&path) || (days > 0 && age < limit) {
            continue;
        }
        if fs::remove_file(&path).is_ok() {
            remove_sidecars(&path);
            n += 1;
            bytes += size;
        }
    }
    Ok((n, bytes))
}

/// Which saved files an automatic cleanup removes. `files` holds (size, age in seconds, in use by an open
/// terminal); the result is the indexes to delete. `older` 0 = no age rule, `max` 0 = no size rule. Once the
/// total is over `max`, the oldest closed files go first, or every closed file when `whole` is set.
fn plan_cleanup(files: &[(u64, u64, bool)], older: u64, max: u64, whole: bool) -> Vec<usize> {
    let mut del = vec![false; files.len()];
    if older > 0 {
        for (i, f) in files.iter().enumerate() {
            if !f.2 && f.1 >= older {
                del[i] = true;
            }
        }
    }
    if max > 0 {
        let kept = |del: &[bool]| files.iter().zip(del).filter(|(_, d)| !**d).map(|(f, _)| f.0).sum::<u64>();
        if kept(&del) > max {
            let mut order: Vec<usize> = (0..files.len()).filter(|&i| !del[i] && !files[i].2).collect();
            order.sort_by(|&a, &b| files[b].1.cmp(&files[a].1)); // oldest first
            for i in order {
                if !whole && kept(&del) <= max {
                    break;
                }
                del[i] = true;
            }
        }
    }
    (0..files.len()).filter(|&i| del[i]).collect()
}

/// Applies the automatic cleanup rules. Returns (files deleted, bytes freed).
#[tauri::command]
fn autoclean(app: AppHandle, state: State<'_, AppState>, older_secs: u64, max_bytes: u64, whole: bool) -> Result<(u64, u64), String> {
    let live: Vec<PathBuf> = state.sessions.lock().unwrap().values().map(|s| s.run_path.clone()).collect();
    let files = run_files(&app)?;
    let info: Vec<(u64, u64, bool)> = files.iter().map(|(p, size, age)| (*size, *age, live.contains(p))).collect();
    let (mut n, mut bytes) = (0u64, 0u64);
    for i in plan_cleanup(&info, older_secs, max_bytes, whole) {
        if fs::remove_file(&files[i].0).is_ok() {
            remove_sidecars(&files[i].0);
            n += 1;
            bytes += files[i].1;
        }
    }
    Ok((n, bytes))
}

/// Deletes the named saved output files (never one an open terminal still writes to).
#[tauri::command]
fn delete_runs(app: AppHandle, state: State<'_, AppState>, names: Vec<String>) -> Result<(u64, u64), String> {
    let live: Vec<PathBuf> = state.sessions.lock().unwrap().values().map(|s| s.run_path.clone()).collect();
    let (mut n, mut bytes) = (0u64, 0u64);
    for name in names {
        let path = run_path_by_name(&app, &name)?;
        if live.contains(&path) {
            continue;
        }
        let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if fs::remove_file(&path).is_ok() {
            remove_sidecars(&path);
            n += 1;
            bytes += size;
        }
    }
    Ok((n, bytes))
}

#[derive(Serialize)]
struct RunInfo {
    name: String,
    size: u64,
    /// Last modification, seconds since the Unix epoch.
    modified: u64,
    /// True while a terminal still writes to this file.
    open: bool,
    /// Set when the shell ended in a way worth knowing (an error code, or in the middle of a command), and the last output then.
    ended: Option<String>,
    ended_tail: String,
}

/// Saved output files of this and earlier sessions, newest first.
#[tauri::command(async)]
fn list_runs(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<RunInfo>, String> {
    let live: Vec<PathBuf> = state.sessions.lock().unwrap().values().map(|s| s.run_path.clone()).collect();
    let mut out = Vec::new();
    for (path, size, age) in run_files(&app)? {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let (ended, ended_tail) = match read_end(&path) {
            Some((a, b)) => (Some(a), b),
            None => (None, String::new()),
        };
        out.push(RunInfo { open: live.contains(&path), name, size, modified: now.saturating_sub(age), ended, ended_tail });
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified).then(b.name.cmp(&a.name)));
    Ok(out)
}

/// Path of a saved output file by name; refuses anything that is not a plain `run-*.raw` name.
fn run_path_by_name(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    if !is_run_name(name) || name.contains('/') || name.contains('\\') {
        return Err("not a saved output file".into());
    }
    Ok(data_dir(&app)?.join("runs").join(name))
}

/// Compresses `src` into `dst` (gzip). `dst` must not exist yet.
fn gzip_file(src: &Path, dst: &Path) -> io::Result<()> {
    let mut input = BufReader::new(File::open(src)?);
    let mut enc = GzEncoder::new(BufWriter::new(create_private(dst, true)?), Compression::fast());
    io::copy(&mut input, &mut enc)?;
    let mut out = enc.finish()?;
    out.flush()?;
    out.get_ref().sync_all()
}

/// Unpacks a gzip file into `dst` (must not exist yet).
fn gunzip_file(src: &Path, dst: &Path) -> io::Result<()> {
    let mut dec = GzDecoder::new(BufReader::new(File::open(src)?));
    let mut out = BufWriter::new(create_private(dst, true)?);
    io::copy(&mut dec, &mut out)?;
    out.flush()
}

/// The plain (uncompressed) file behind a saved name. The viewer reads byte ranges, so a `.raw.gz` is unpacked once
/// into the `cache` folder (emptied at every start) and that copy is used.
fn plain_run_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    let path = run_path_by_name(app, name)?;
    if !name.ends_with(".gz") {
        return Ok(path);
    }
    let cache = data_dir(&app)?.join("cache");
    create_private_dir(&cache).map_err(|e| e.to_string())?;
    let out = cache.join(name.trim_end_matches(".gz"));
    if out.exists() {
        return Ok(out);
    }
    let tmp = cache.join(format!("{name}.part"));
    let _ = fs::remove_file(&tmp);
    if let Err(e) = gunzip_file(&path, &tmp) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not unpack {name}: {e}"));
    }
    fs::rename(&tmp, &out).map_err(|e| e.to_string())?;
    Ok(out)
}

/// Size in bytes of the unpacked copies of compressed sessions (the cache folder).
#[tauri::command(async)]
fn cache_size(app: AppHandle) -> u64 {
    let Ok(dir) = data_dir(&app) else { return 0 };
    fs::read_dir(dir.join("cache")).map(|rd| rd.flatten().filter_map(|e| e.metadata().ok()).filter(|m| m.is_file()).map(|m| m.len()).sum()).unwrap_or(0)
}

/// Empties the folder of unpacked copies (called once when the app starts).
#[tauri::command]
fn clear_unpacked(app: AppHandle) {
    if let Ok(dir) = data_dir(&app) {
        let _ = fs::remove_dir_all(dir.join("cache"));
    }
}

/// Which saved files an automatic compression packs. `files` holds (size, age in seconds, in use by an open terminal,
/// already compressed); the result is the indexes to compress. `older` 0 = no age rule, `max` 0 = no size rule: once the
/// uncompressed files add up to more than `max`, the oldest are packed first. Files younger than 10 minutes, files in use
/// and files already packed are never chosen.
fn plan_compress(files: &[(u64, u64, bool, bool)], older: u64, max: u64) -> Vec<usize> {
    const MIN_AGE: u64 = 600;
    let ok = |f: &(u64, u64, bool, bool)| !f.2 && !f.3 && f.1 >= MIN_AGE;
    let mut pick = vec![false; files.len()];
    if older > 0 {
        for (i, f) in files.iter().enumerate() {
            if ok(f) && f.1 >= older {
                pick[i] = true;
            }
        }
    }
    if max > 0 {
        let plain = |pick: &[bool]| files.iter().zip(pick).filter(|(f, p)| !f.3 && !**p).map(|(f, _)| f.0).sum::<u64>();
        if plain(&pick) > max {
            let mut order: Vec<usize> = (0..files.len()).filter(|&i| !pick[i] && ok(&files[i])).collect();
            order.sort_by(|&a, &b| files[b].1.cmp(&files[a].1)); // oldest first
            for i in order {
                if plain(&pick) <= max {
                    break;
                }
                pick[i] = true;
            }
        }
    }
    (0..files.len()).filter(|&i| pick[i]).collect()
}

/// Replaces `run-x.raw` by `run-x.raw.gz` (same modification time, so age rules keep working). The original is removed
/// only after the compressed file is complete. Returns the size of the compressed file.
fn pack_run(src: &Path) -> Option<u64> {
    let with = |ext: &str| {
        let mut s = src.as_os_str().to_owned();
        s.push(ext);
        PathBuf::from(s)
    };
    let (dst, tmp) = (with(".gz"), with(".gz.tmp"));
    if dst.exists() {
        return None;
    }
    let mtime = fs::metadata(src).and_then(|m| m.modified()).ok();
    let _ = fs::remove_file(&tmp);
    if gzip_file(src, &tmp).is_err() {
        let _ = fs::remove_file(&tmp);
        return None;
    }
    if let (Some(t), Ok(f)) = (mtime, fs::OpenOptions::new().write(true).open(&tmp)) {
        let _ = f.set_modified(t);
    }
    if fs::rename(&tmp, &dst).is_err() {
        let _ = fs::remove_file(&tmp);
        return None;
    }
    let size = fs::metadata(&dst).map(|m| m.len()).unwrap_or(0);
    fs::remove_file(src).ok()?;
    Some(size)
}

/// Applies the automatic compression rules. Returns (files compressed, bytes saved).
#[tauri::command]
async fn autocompress(app: AppHandle, state: State<'_, AppState>, older_secs: u64, max_bytes: u64) -> Result<(u64, u64), String> {
    let live: Vec<PathBuf> = state.sessions.lock().unwrap().values().map(|s| s.run_path.clone()).collect();
    let files = run_files(&app)?;
    let info: Vec<(u64, u64, bool, bool)> = files
        .iter()
        .map(|(p, size, age)| (*size, *age, live.contains(p), p.extension().map_or(false, |e| e == "gz")))
        .collect();
    let (mut n, mut saved) = (0u64, 0u64);
    for i in plan_compress(&info, older_secs, max_bytes) {
        if let Some(packed) = pack_run(&files[i].0) {
            n += 1;
            saved += files[i].1.saturating_sub(packed);
        }
    }
    Ok((n, saved))
}

/// Finds the commands in a saved output file by running it through the same OSC 133 scanner
/// as live output. Returns each block with its command text. Durations are not known (`ms` is 0).
#[tauri::command]
async fn scan_run(app: AppHandle, name: String) -> Result<Vec<(Block, String)>, String> {
    let path = plain_run_path(&app, &name)?;
    let times = read_times(&data_dir(&app)?.join("runs").join(&name));
    let token = fs::read_to_string(token_path(&data_dir(&app)?.join("runs").join(&name))).ok().map(|t| t.trim().to_string());
    if token.as_deref() == Some("") {
        return Ok(Vec::new()); // a shell without integration
    }
    let mut f = File::open(&path).map_err(|e| e.to_string())?;
    let mut scanner = Scanner::for_history(token);
    let mut blocks = Vec::new();
    let mut buf = vec![0u8; 1 << 20];
    let mut offset = 0u64;
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        scanner.feed(&buf[..n], offset, &mut |b| blocks.push(b));
        offset += n as u64;
    }
    let mut out = Vec::with_capacity(blocks.len());
    for mut b in blocks {
        b.at = times.get(&b.cmd_start).copied().unwrap_or(0);
        if let Some(c) = b.command.clone() {
            out.push((b, c));
            continue;
        }
        let len = b.start.saturating_sub(b.cmd_start).min(2000) as usize;
        let mut cmd = vec![0u8; len];
        f.seek(SeekFrom::Start(b.cmd_start)).map_err(|e| e.to_string())?;
        f.read_exact(&mut cmd).map_err(|e| e.to_string())?;
        out.push((b, strip_ansi(&cmd)));
    }
    Ok(out)
}

/// Opens a command's output from a saved file of an earlier session in the viewer.
#[tauri::command]
async fn analyze_open_run(app: AppHandle, state: State<'_, AppState>, name: String, start: u64, end: u64, view: Option<u32>) -> Result<u64, String> {
    if end < start {
        return Err("bad range".into());
    }
    let path = plain_run_path(&app, &name)?;
    set_analysis(&state, view, path, start, end)
}

/// Size in bytes of a session's run file (for analysing its full output).
#[tauri::command]
fn session_len(state: State<'_, AppState>, id: u32) -> Result<u64, String> {
    let path = session_path(&state, id)?;
    Ok(fs::metadata(path).map_err(|e| e.to_string())?.len())
}

#[tauri::command]
fn home_dir() -> Option<String> {
    std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).ok()
}

fn session_path(state: &State<'_, AppState>, id: u32) -> Result<PathBuf, String> {
    let guard = state.sessions.lock().unwrap();
    Ok(guard.get(&id).ok_or("no session")?.run_path.clone())
}

/// Returns the plain text of a byte range of a session's run file (escape sequences removed).
#[tauri::command(async)]
fn read_block(state: State<'_, AppState>, session: u32, start: u64, end: u64) -> Result<String, String> {
    if end < start {
        return Err("bad range".into());
    }
    if end - start > MAX_BLOCK_READ {
        return Err(format!("That output is {} MB, too large to copy in one piece. Open it in the viewer and copy a selection.", (end - start) >> 20));
    }
    let path = session_path(&state, session)?;
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; (end - start) as usize];
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(strip_ansi(&buf))
}

/// Frees the line index of a viewer that was closed.
#[tauri::command]
fn analyze_close(state: State<'_, AppState>, view: Option<u32>) {
    state.analysis.lock().unwrap().remove(&view.unwrap_or(0));
}

/// The line index of one viewer. Each viewer has its own `view` number (none = 0), so two viewers never see each other's file.
fn current_analysis(state: &State<'_, AppState>, view: Option<u32>) -> Result<Arc<Analysis>, String> {
    state.analysis.lock().unwrap().get(&view.unwrap_or(0)).cloned().ok_or_else(|| "no block open".to_string())
}

/// Calls `on_nl` with the absolute offset of every `\n` in `from..to`, reading the file in 4 MB pieces
/// so memory does not grow with the size of the range.
fn each_newline(f: &mut File, from: u64, to: u64, mut on_nl: impl FnMut(u64)) -> Result<(), String> {
    f.seek(SeekFrom::Start(from)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; 4 << 20];
    let mut pos = from;
    while pos < to {
        let n = ((to - pos) as usize).min(buf.len());
        f.read_exact(&mut buf[..n]).map_err(|e| e.to_string())?;
        for (i, &b) in buf[..n].iter().enumerate() {
            if b == b'\n' {
                on_nl(pos + i as u64);
            }
        }
        pos += n as u64;
    }
    Ok(())
}

/// Line-start offsets of the byte range `start..end` of a file.
fn index_file(path: &Path, start: u64, end: u64) -> Result<LineStarts, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut starts = LineStarts::new();
    if end > start {
        starts.push(start);
        each_newline(&mut f, start, end, |p| {
            if p + 1 < end {
                starts.push(p + 1);
            }
        })?;
    }
    Ok(starts)
}

fn set_analysis(state: &State<'_, AppState>, view: Option<u32>, path: PathBuf, start: u64, end: u64) -> Result<u64, String> {
    let starts = index_file(&path, start, end)?;
    let n = starts.len() as u64;
    state.analysis.lock().unwrap().insert(view.unwrap_or(0), Arc::new(Analysis { path, starts, end, ends: None }));
    Ok(n)
}

/// Builds the line index for a command's output and returns its line count.
#[tauri::command]
async fn analyze_open(state: State<'_, AppState>, session: u32, start: u64, end: u64, view: Option<u32>) -> Result<u64, String> {
    if end < start {
        return Err("bad range".into());
    }
    let path = session_path(&state, session)?;
    set_analysis(&state, view, path, start, end)
}

/// The same single-range view with its end moved to `end` (the command's output has grown, or the final end is
/// now known and is a little earlier than the last poll). Only the new bytes are read.
fn extend_analysis(old: &Analysis, end: u64) -> Result<Analysis, String> {
    if old.ends.is_some() {
        return Err("This view cannot follow live output.".into());
    }
    let mut starts = old.starts.clone();
    if end < old.end {
        starts.keep_below(end);
    } else if end > old.end {
        let mut f = File::open(&old.path).map_err(|e| e.to_string())?;
        // the byte before the old end tells whether the last line was complete; if not, the new bytes continue it
        let prev_newline = if old.starts.is_empty() {
            true
        } else {
            f.seek(SeekFrom::Start(old.end - 1)).map_err(|e| e.to_string())?;
            let mut one = [0u8; 1];
            f.read_exact(&mut one).map_err(|e| e.to_string())?;
            one[0] == b'\n'
        };
        if prev_newline {
            starts.push(old.end);
        }
        each_newline(&mut f, old.end, end, |p| {
            if p + 1 < end {
                starts.push(p + 1);
            }
        })?;
    }
    Ok(Analysis { path: old.path.clone(), starts, end, ends: None })
}

/// Moves the end of the open single-range view (see `extend_analysis`) and returns the new line count.
#[tauri::command]
async fn analyze_extend(state: State<'_, AppState>, end: u64, view: Option<u32>) -> Result<u64, String> {
    let old = current_analysis(&state, view)?;
    if end == old.end {
        return Ok(old.starts.len() as u64);
    }
    let next = extend_analysis(&old, end)?;
    let n = next.starts.len() as u64;
    state.analysis.lock().unwrap().insert(view.unwrap_or(0), Arc::new(next));
    Ok(n)
}

/// Opens several output ranges of a session's run file as one view, leaving out what lies between
/// them (prompts and typed commands).
#[tauri::command]
async fn analyze_open_ranges(state: State<'_, AppState>, session: u32, ranges: Vec<(u64, u64)>, view: Option<u32>) -> Result<u64, String> {
    let path = session_path(&state, session)?;
    let mut starts = LineStarts::new();
    let mut ends = Vec::new();
    for &(from, to) in &ranges {
        if to < from {
            return Err("bad range".into());
        }
        let seg = index_file(&path, from, to)?;
        for i in 0..seg.len() {
            starts.push(seg.get(i));
            ends.push(if i + 1 < seg.len() { seg.get(i + 1) } else { to });
        }
    }
    let n = starts.len() as u64;
    let end = ends.last().copied().unwrap_or(0);
    state.analysis.lock().unwrap().insert(view.unwrap_or(0), Arc::new(Analysis { path, starts, end, ends: Some(ends) }));
    Ok(n)
}

/// Analyzes text pasted by the user (for example a log copied from another terminal).
#[tauri::command]
async fn analyze_open_text(app: AppHandle, state: State<'_, AppState>, text: String, view: Option<u32>) -> Result<u64, String> {
    let dir = data_dir(&app)?.join("imports");
    create_private_dir(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("last-paste.txt");
    create_private(&path, false).and_then(|mut f| f.write_all(text.as_bytes())).map_err(|e| e.to_string())?;
    set_analysis(&state, view, path, 0, text.len() as u64)
}

/// Analyzes any text file on disk (read only), for example a log file dropped onto the window.
#[tauri::command]
async fn analyze_open_file(state: State<'_, AppState>, path: String, view: Option<u32>) -> Result<u64, String> {
    let path = PathBuf::from(path);
    let len = fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if len > 1 << 30 {
        return Err("That file is larger than 1 GiB, which the viewer can't load yet.".into());
    }
    set_analysis(&state, view, path, 0, len)
}

/// Length of every line in UTF-16 units (what JavaScript counts), as little-endian u32s.
#[tauri::command]
async fn analyze_lengths(state: State<'_, AppState>, view: Option<u32>) -> Result<tauri::ipc::Response, String> {
    let a = current_analysis(&state, view)?;
    let total = a.starts.len();
    let mut out: Vec<u8> = Vec::with_capacity(total * 4);
    let mut from = 0;
    while from < total {
        let to = (from + 20_000).min(total);
        for line in a.read(from, to)? {
            let n: usize = line.chars().map(|c| c.len_utf16()).sum();
            out.extend_from_slice(&(n.min(u32::MAX as usize) as u32).to_le_bytes());
        }
        from = to;
    }
    Ok(tauri::ipc::Response::new(out))
}

#[tauri::command]
async fn analyze_lines(state: State<'_, AppState>, from: u64, count: u64, view: Option<u32>) -> Result<Vec<String>, String> {
    let a = current_analysis(&state, view)?;
    a.read(from as usize, (from + count) as usize)
}

#[derive(Serialize)]
struct Group {
    first: u64,
    count: u64,
    /// Template with number ranges, e.g. `item ⟨1…5000, +1⟩`; None for exact repeats.
    summary: Option<String>,
}

enum Tok<'a> {
    Text(&'a str),
    Num(&'a str),
}

/// Splits a line into text and standalone numbers. A digit run only counts as a number when it is
/// not glued to letters or underscores (so `sda1`, `v2` and hex ids stay literal) and fits in an i64.
fn tokenize(line: &str) -> Vec<Tok<'_>> {
    let b = line.as_bytes();
    let mut toks = Vec::new();
    let mut text_start = 0;
    let mut i = 0;
    while i < b.len() {
        if !b[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        let glued = |c: u8| c.is_ascii_alphabetic() || c == b'_';
        let before = start > 0 && glued(b[start - 1]);
        let after = i < b.len() && glued(b[i]);
        if !before && !after && i - start <= 18 {
            toks.push(Tok::Text(&line[text_start..start]));
            toks.push(Tok::Num(&line[start..i]));
            text_start = i;
        }
    }
    toks.push(Tok::Text(&line[text_start..]));
    toks
}

fn shape_key(toks: &[Tok]) -> String {
    let mut k = String::new();
    for t in toks {
        match t {
            // \u{1} stands for a number, so a real \u{1} (or the escape character) in the text is written as an escape pair
            Tok::Text(s) => {
                for c in s.chars() {
                    match c {
                        '\u{1}' => k.push_str("\u{2}1"),
                        '\u{2}' => k.push_str("\u{2}2"),
                        c => k.push(c),
                    }
                }
            }
            Tok::Num(_) => k.push('\u{1}'),
        }
    }
    k
}

struct Slot {
    min: i64,
    max: i64,
    min_s: String,
    max_s: String,
    prev: i64,
    step: Option<i64>,
    uniform: bool,
    seen: u64,
}

struct Run {
    key: String,
    first: usize,
    count: usize,
    texts: Vec<String>,
    slots: Vec<Slot>,
}

impl Run {
    fn new(i: usize, key: String, toks: &[Tok]) -> Run {
        let mut run = Run { key, first: i, count: 0, texts: Vec::new(), slots: Vec::new() };
        for t in toks {
            match t {
                Tok::Text(s) => run.texts.push((*s).to_string()),
                Tok::Num(n) => {
                    let v: i64 = n.parse().unwrap_or(0);
                    run.slots.push(Slot { min: v, max: v, min_s: (*n).into(), max_s: (*n).into(), prev: v, step: None, uniform: true, seen: 0 });
                }
            }
        }
        run
    }

    fn add(&mut self, toks: &[Tok]) {
        self.count += 1;
        let mut si = 0;
        for t in toks {
            if let Tok::Num(n) = t {
                let v: i64 = n.parse().unwrap_or(0);
                let Some(s) = self.slots.get_mut(si) else { break };
                if s.seen > 0 {
                    let d = v - s.prev;
                    match s.step {
                        None if s.seen == 1 => s.step = Some(d),
                        Some(prev_d) if prev_d == d => {}
                        _ => s.uniform = false,
                    }
                    if v < s.min {
                        s.min = v;
                        s.min_s = (*n).into();
                    }
                    if v > s.max {
                        s.max = v;
                        s.max_s = (*n).into();
                    }
                }
                s.prev = v;
                s.seen += 1;
                si += 1;
            }
        }
    }

    fn summary(&self) -> Option<String> {
        if self.slots.iter().all(|s| s.min == s.max) {
            return None;
        }
        let mut out = String::new();
        for (i, text) in self.texts.iter().enumerate() {
            out.push_str(text);
            if let Some(s) = self.slots.get(i) {
                if s.min == s.max {
                    out.push_str(&s.min_s);
                } else if let (true, Some(d)) = (s.uniform, s.step) {
                    out.push_str(&format!("⟨{}…{}, {:+}⟩", s.min_s, s.max_s, d));
                } else {
                    out.push_str(&format!("⟨{}…{}⟩", s.min_s, s.max_s));
                }
            }
        }
        Some(out)
    }
}


const MAX_VARS: usize = 3;
const MAX_VALUES: usize = 6;

/// The distinct values seen at one varying word position of a run of similar lines.
struct Field {
    vals: Vec<(String, u64)>,
    other: u64,
    all_num: bool,
    min: Option<(i64, String)>,
    max: Option<(i64, String)>,
}

impl Field {
    fn new(value: &str, n: u64) -> Field {
        let mut f = Field { vals: Vec::new(), other: 0, all_num: true, min: None, max: None };
        f.add(value, n);
        f
    }

    fn add(&mut self, v: &str, n: u64) {
        match v.parse::<i64>() {
            Ok(x) if v.len() <= 18 => {
                if self.min.as_ref().map_or(true, |m| x < m.0) {
                    self.min = Some((x, v.to_string()));
                }
                if self.max.as_ref().map_or(true, |m| x > m.0) {
                    self.max = Some((x, v.to_string()));
                }
            }
            _ => self.all_num = false,
        }
        if let Some(e) = self.vals.iter_mut().find(|e| e.0 == v) {
            e.1 += n;
        } else if self.vals.len() < MAX_VALUES {
            self.vals.push((v.to_string(), n));
        } else {
            self.other += n;
        }
    }

    fn render(&self) -> String {
        if self.other == 0 {
            let parts: Vec<String> = self.vals.iter().map(|(v, n)| format!("{v} ×{n}")).collect();
            format!("⟨{}⟩", parts.join(", "))
        } else if let (true, Some(lo), Some(hi)) = (self.all_num, &self.min, &self.max) {
            format!("⟨{}…{}⟩", lo.1, hi.1)
        } else {
            let parts: Vec<String> = self.vals.iter().take(4).map(|(v, n)| format!("{v} ×{n}")).collect();
            format!("⟨{}, +{} more lines⟩", parts.join(", "), self.other + self.vals.iter().skip(4).map(|v| v.1).sum::<u64>())
        }
    }
}

/// A run of consecutive lines with the same word count that differ in at most MAX_VARS positions.
struct FieldRun {
    first: usize,
    count: usize,
    base: Vec<String>,
    fields: Vec<Option<Field>>,
}

impl FieldRun {
    fn new(first: usize, toks: Vec<String>) -> FieldRun {
        let fields = (0..toks.len()).map(|_| None).collect();
        FieldRun { first, count: 1, base: toks, fields }
    }

    fn try_add(&mut self, toks: &[String]) -> bool {
        let len = self.base.len();
        if toks.len() != len {
            return false;
        }
        let new_vars: Vec<usize> = (0..len).filter(|&i| self.fields[i].is_none() && toks[i] != self.base[i]).collect();
        let vars = self.fields.iter().filter(|f| f.is_some()).count() + new_vars.len();
        let constants = len - vars;
        if vars > MAX_VARS || constants == 0 || constants * 2 < len {
            return false;
        }
        for i in new_vars {
            self.fields[i] = Some(Field::new(&self.base[i], self.count as u64));
        }
        for (i, f) in self.fields.iter_mut().enumerate() {
            if let Some(f) = f {
                f.add(&toks[i], 1);
            }
        }
        self.count += 1;
        true
    }

    fn summary(&self) -> Option<String> {
        if self.fields.iter().all(|f| f.is_none()) {
            return None;
        }
        let parts: Vec<String> = self
            .base
            .iter()
            .zip(&self.fields)
            .map(|(b, f)| f.as_ref().map_or_else(|| b.clone(), |f| f.render()))
            .collect();
        Some(parts.join(" "))
    }
}

fn group_fields(a: &Analysis) -> Result<Vec<Group>, String> {
    let total = a.starts.len();
    let mut groups = Vec::new();
    let mut run: Option<FieldRun> = None;
    let mut from = 0;
    while from < total {
        let to = (from + 20_000).min(total);
        for (k, line) in a.read(from, to)?.into_iter().enumerate() {
            let toks: Vec<String> = line.split(' ').map(String::from).collect();
            if let Some(r) = run.as_mut() {
                if r.try_add(&toks) {
                    continue;
                }
            }
            if let Some(r) = run.take() {
                if r.count >= 2 {
                    groups.push(Group { first: r.first as u64, count: r.count as u64, summary: r.summary() });
                }
            }
            run = Some(FieldRun::new(from + k, toks));
        }
        from = to;
    }
    if let Some(r) = run.take() {
        if r.count >= 2 {
            groups.push(Group { first: r.first as u64, count: r.count as u64, summary: r.summary() });
        }
    }
    Ok(groups)
}

/// Longest block of lines that block folding looks for.
const MAX_BLOCK: usize = 12;

/// Finds runs where a block of 2..=MAX_BLOCK lines repeats back to back at least twice, given one
/// hash per line. Returns (first line, block length, repeats). Runs of identical neighbouring
/// lines (block length 1) are left to the other folding modes.
fn block_repeats(h: &[u64]) -> Vec<(usize, usize, usize)> {
    let n = h.len();
    let mut out = Vec::new();
    let mut i = 0;
    while i < n {
        let mut best: Option<(usize, usize)> = None;
        for p in 2..=MAX_BLOCK {
            if i + 2 * p > n {
                break;
            }
            if (1..p).all(|j| h[i + j] == h[i]) {
                continue;
            }
            let mut r = 1;
            while i + (r + 1) * p <= n && (0..p).all(|j| h[i + r * p + j] == h[i + j]) {
                r += 1;
            }
            if r >= 2 && best.map_or(true, |(bp, br)| r * p > br * bp) {
                best = Some((p, r));
            }
        }
        if let Some((p, r)) = best {
            out.push((i, p, r));
            i += p * r;
        } else {
            i += 1;
        }
    }
    out
}

/// Folds repeated multi-line blocks (e.g. the same stack trace or record over and over).
/// With `numbers`, lines that differ only in standalone numbers count as equal.
fn group_blocks(a: &Analysis, numbers: bool) -> Result<Vec<Group>, String> {
    let total = a.starts.len();
    let mut h: Vec<u64> = Vec::with_capacity(total);
    let mut from = 0;
    while from < total {
        let to = (from + 20_000).min(total);
        for line in a.read(from, to)? {
            let mut s = DefaultHasher::new();
            if numbers {
                pattern_of(&line).hash(&mut s);
            } else {
                line.hash(&mut s);
            }
            h.push(s.finish());
        }
        from = to;
    }
    let mut groups = Vec::new();
    for (first, p, r) in block_repeats(&h) {
        let head = a.read(first, first + 1)?.into_iter().next().unwrap_or_default();
        let head: String = head.chars().take(80).collect();
        groups.push(Group { first: first as u64, count: (p * r) as u64, summary: Some(format!("⟲ {p}-line block × {r}: {head} …")) });
    }
    Ok(groups)
}

#[derive(Serialize)]
struct Pattern {
    template: String,
    count: u64,
    first: u64,
    last: u64,
}

/// A line with its standalone numbers replaced by `#`; lines with the same result share a pattern.
fn pattern_of(line: &str) -> String {
    shape_key(&tokenize(line)).replace('\u{1}', "#")
}

/// Groups every line of the output by pattern (not just neighbours), most frequent first.
#[tauri::command]
async fn analyze_patterns(state: State<'_, AppState>, view: Option<u32>) -> Result<Vec<Pattern>, String> {
    let a = current_analysis(&state, view)?;
    let total = a.starts.len();
    let mut map: HashMap<String, (u64, u64, u64)> = HashMap::new();
    let mut from = 0;
    while from < total {
        let to = (from + 20_000).min(total);
        for (k, line) in a.read(from, to)?.iter().enumerate() {
            let key = pattern_of(line);
            let i = (from + k) as u64;
            if let Some(e) = map.get_mut(&key) {
                e.0 += 1;
                e.2 = i;
            } else if map.len() < 200_000 {
                map.insert(key, (1, i, i));
            }
        }
        from = to;
    }
    let mut v: Vec<Pattern> = map
        .into_iter()
        .map(|(template, (count, first, last))| Pattern { template, count, first, last })
        .collect();
    v.sort_by(|a, b| b.count.cmp(&a.count).then(a.first.cmp(&b.first)));
    v.truncate(1000);
    Ok(v)
}

/// Line numbers (0-based) belonging to one pattern, capped at 200k.
#[tauri::command]
async fn analyze_pattern_lines(state: State<'_, AppState>, template: String, view: Option<u32>) -> Result<Vec<u64>, String> {
    let a = current_analysis(&state, view)?;
    let total = a.starts.len();
    let mut hits = Vec::new();
    let mut from = 0;
    while from < total && hits.len() < 200_000 {
        let to = (from + 20_000).min(total);
        for (k, line) in a.read(from, to)?.iter().enumerate() {
            if pattern_of(line) == template {
                hits.push((from + k) as u64);
            }
        }
        from = to;
    }
    Ok(hits)
}

/// The `YYYY-MM-DD HH:MM` (or with `T`) part of a line's timestamp, with the text after it.
/// The timestamp must start within the first 40 bytes (so a log prefix like `[info] ` is fine).
fn minute_key(line: &str) -> Option<(&str, &str)> {
    let b = line.as_bytes();
    let head = b.len().min(56);
    let d = |i: usize| b[i].is_ascii_digit();
    let mut i = 0;
    while i + 16 <= head && i <= 40 {
        if d(i) && d(i + 1) && d(i + 2) && d(i + 3) && b[i + 4] == b'-' && d(i + 5) && d(i + 6) && b[i + 7] == b'-' && d(i + 8) && d(i + 9)
            && (b[i + 10] == b'T' || b[i + 10] == b' ') && d(i + 11) && d(i + 12) && b[i + 13] == b':' && d(i + 14) && d(i + 15)
        {
            return Some((&line[i..i + 16], &line[i + 16..]));
        }
        i += 1;
    }
    None
}

/// Folds consecutive lines that share the same minute of their timestamp. Lines without a timestamp
/// (stack traces, wrapped text) belong to the minute above them. Returns groups of 2 or more lines;
/// the summary is the minute and the start of its first line.
fn group_minutes(a: &Analysis) -> Result<Vec<Group>, String> {
    let total = a.starts.len();
    let mut groups = Vec::new();
    let mut cur: Option<(usize, usize, String)> = None; // first line, count, summary
    let mut key = String::new();
    let mut from = 0;
    while from < total {
        let to = (from + 20_000).min(total);
        for (k, line) in a.read(from, to)?.into_iter().enumerate() {
            let i = from + k;
            match minute_key(&line) {
                Some((minute, rest)) if cur.is_none() || minute != key => {
                    if let Some((first, count, summary)) = cur.take() {
                        if count >= 2 {
                            groups.push(Group { first: first as u64, count: count as u64, summary: Some(summary) });
                        }
                    }
                    key = minute.to_string();
                    let text = rest.trim_start_matches(|c: char| c.is_ascii_digit() || ":.,+-Z".contains(c)).trim();
                    let preview: String = text.chars().take(100).collect();
                    cur = Some((i, 1, format!("{minute}  ▸  {preview}")));
                }
                _ => {
                    if let Some(c) = cur.as_mut() {
                        c.1 += 1;
                    }
                }
            }
        }
        from = to;
    }
    if let Some((first, count, summary)) = cur {
        if count >= 2 {
            groups.push(Group { first: first as u64, count: count as u64, summary: Some(summary) });
        }
    }
    Ok(groups)
}

/// Finds runs of consecutive lines to fold. `mode` is "exact" (identical lines) or "numbers"
/// (lines identical except for standalone numbers). Returns runs of 2 or more lines.
#[tauri::command]
async fn analyze_groups(state: State<'_, AppState>, mode: String, view: Option<u32>) -> Result<Vec<Group>, String> {
    let a = current_analysis(&state, view)?;
    if mode == "fields" {
        return group_fields(&a);
    }
    if mode == "minutes" {
        return group_minutes(&a);
    }
    if mode == "blocks" || mode == "blocks-numbers" {
        return group_blocks(&a, mode == "blocks-numbers");
    }
    let numbers = mode == "numbers";
    let total = a.starts.len();
    let mut groups = Vec::new();
    let mut run: Option<Run> = None;
    let mut from = 0;

    let mut close = |run: &mut Option<Run>| {
        if let Some(r) = run.take() {
            if r.count >= 2 {
                groups.push(Group { first: r.first as u64, count: r.count as u64, summary: r.summary() });
            }
        }
    };

    while from < total {
        let to = (from + 20_000).min(total);
        for (k, line) in a.read(from, to)?.into_iter().enumerate() {
            let i = from + k;
            let toks = if numbers { tokenize(&line) } else { vec![Tok::Text(&line)] };
            let key = shape_key(&toks);
            if run.as_ref().map_or(false, |r| r.key == key) {
                run.as_mut().unwrap().add(&toks);
            } else {
                close(&mut run);
                let mut r = Run::new(i, key, &toks);
                r.add(&toks);
                run = Some(r);
            }
        }
        from = to;
    }
    close(&mut run);
    Ok(groups)
}

/// True when `hay` (already lower case) contains `word` (lower case) as a whole word.
fn has_word(hay: &str, word: &str) -> bool {
    if word.is_empty() {
        return false;
    }
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let mut from = 0;
    while let Some(p) = hay[from..].find(word) {
        let s = from + p;
        let e = s + word.len();
        let before_ok = hay[..s].chars().next_back().map_or(true, |c| !is_word(c));
        let after_ok = hay[e..].chars().next().map_or(true, |c| !is_word(c));
        if before_ok && after_ok {
            return true;
        }
        from = s + hay[s..].chars().next().map_or(1, |c| c.len_utf8());
    }
    false
}

#[derive(Serialize)]
struct Severity {
    /// 0-based lines containing one of the error words, capped at 200k.
    err: Vec<u64>,
    /// Lines with a warning word but no error word, capped at 200k.
    warn: Vec<u64>,
}

/// Finds the lines that contain an error word or a warning word (whole words, any case).
#[tauri::command]
async fn analyze_severity(state: State<'_, AppState>, err: Vec<String>, warn: Vec<String>, view: Option<u32>) -> Result<Severity, String> {
    let a = current_analysis(&state, view)?;
    let lower = |v: Vec<String>| -> Vec<String> { v.into_iter().map(|w| w.trim().to_lowercase()).filter(|w| !w.is_empty()).collect() };
    let (err, warn) = (lower(err), lower(warn));
    let (mut e_hits, mut w_hits) = (Vec::new(), Vec::new());
    let total = a.starts.len();
    let mut from = 0;
    while from < total {
        let to = (from + 20_000).min(total);
        for (k, line) in a.read(from, to)?.iter().enumerate() {
            let low = line.to_lowercase();
            let i = (from + k) as u64;
            if e_hits.len() < 200_000 && err.iter().any(|w| has_word(&low, w)) {
                e_hits.push(i);
            } else if w_hits.len() < 200_000 && warn.iter().any(|w| has_word(&low, w)) {
                w_hits.push(i);
            }
        }
        from = to;
    }
    Ok(Severity { err: e_hits, warn: w_hits })
}

/// Returns the line numbers (0-based) containing the query, capped at 200k matches.
#[tauri::command]
async fn analyze_search(state: State<'_, AppState>, query: String, case_sensitive: bool, view: Option<u32>) -> Result<Vec<u64>, String> {
    let a = current_analysis(&state, view)?;
    let needle = if case_sensitive { query } else { query.to_lowercase() };
    let mut hits = Vec::new();
    let total = a.starts.len();
    let mut from = 0;
    while from < total && hits.len() < 200_000 {
        let to = (from + 20_000).min(total);
        for (k, line) in a.read(from, to)?.iter().enumerate() {
            let found = if case_sensitive { line.contains(&needle) } else { line.to_lowercase().contains(&needle) };
            if found {
                hits.push((from + k) as u64);
            }
        }
        from = to;
    }
    Ok(hits)
}

/// Removes escape sequences and collapses carriage-return rewrites to the final text of each line.
fn strip_ansi(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != 0x1b {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        i += 1;
        match bytes.get(i) {
            Some(b'[') => {
                i += 1;
                while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                    i += 1;
                }
                i += 1;
            }
            Some(b']') => {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && bytes.get(i + 1) == Some(&b'\\') {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            }
            // ESC, intermediate bytes 0x20-0x2f, one final byte (ESC ( B, ESC # 8, ...)
            Some(0x20..=0x2f) => {
                while i < bytes.len() && (0x20..=0x2f).contains(&bytes[i]) {
                    i += 1;
                }
                i += 1;
            }
            Some(_) => i += 1,
            None => {}
        }
    }
    String::from_utf8_lossy(&out)
        .split('\n')
        .map(|l| l.trim_end_matches('\r').rsplit('\r').next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
}

/// What the command line asks for: `digterm file.log`, or `some-command | digterm -` for piped input.
#[derive(Debug, PartialEq)]
enum Startup {
    Nothing,
    File(String),
    Stdin,
}

fn parse_startup(args: &[String]) -> Startup {
    // flags (the windowing system may add some) are ignored; `-` alone means "read standard input"
    match args.iter().find(|a| a.as_str() == "-" || !a.starts_with('-')) {
        Some(a) if a == "-" => Startup::Stdin,
        Some(a) => Startup::File(a.clone()),
        None => Startup::Nothing,
    }
}

/// File the viewer should open when the app starts (a file argument, or piped input saved to a temp file).
static STARTUP: OnceLock<PathBuf> = OnceLock::new();

/// Handles the command line before the window opens. Piped input is read to its end first, so the
/// window appears when the producing command has finished.
fn resolve_startup() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let path = match parse_startup(&args) {
        Startup::Nothing => return,
        Startup::File(f) => {
            let p = PathBuf::from(&f);
            if !p.is_file() {
                eprintln!("digterm: {f} is not a file");
                return;
            }
            fs::canonicalize(&p).unwrap_or(p)
        }
        Startup::Stdin => {
            let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            // XDG_RUNTIME_DIR is private to the user; the shared temp folder is only the fallback
            let dir = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|d| d.is_dir()).unwrap_or_else(std::env::temp_dir);
            let p = dir.join(format!("digterm-pipe-{ts}-{}.txt", std::process::id()));
            let Ok(mut f) = create_private(&p, true) else { return };
            // the viewer can open up to 1 GiB, so that is all that is kept
            let n = std::io::copy(&mut std::io::stdin().lock().take(1 << 30), &mut f).unwrap_or(0);
            if n == 0 {
                let _ = fs::remove_file(&p);
                eprintln!("digterm: nothing was piped in");
                return;
            }
            p
        }
    };
    let _ = STARTUP.set(path);
}

/// The file given on the command line (or the piped input), for the viewer to open at start.
#[tauri::command]
fn startup_open() -> Option<String> {
    STARTUP.get().map(|p| p.to_string_lossy().into_owned())
}

/// Where errors are written (crash.log next to the saved data). Computed without the app handle so a panic hook can use it.
fn crash_log_path() -> PathBuf {
    if let Some(p) = ISOLATED.get() {
        return p.join("crash.log");
    }
    let base = if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
    };
    base.unwrap_or_else(std::env::temp_dir).join("dev.digterm.terminal").join("crash.log")
}

/// Adds one entry to crash.log (best effort, never panics). The file is cut when it grows past 256 KB.
fn log_crash(what: &str, text: &str) {
    let p = crash_log_path();
    if let Some(dir) = p.parent() {
        let _ = fs::create_dir_all(dir);
    }
    if fs::metadata(&p).map_or(false, |m| m.len() > 256 * 1024) {
        let _ = fs::remove_file(&p);
    }
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let clip: String = text.chars().take(4000).collect();
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&p) {
        use std::io::Write;
        let _ = writeln!(f, "[{ts}] {what} (digterm {}): {clip}", env!("CARGO_PKG_VERSION"));
    }
}

/// Errors caught in the window (a script error, a promise that failed) are written to the same file.
#[tauri::command]
fn log_error(text: String) {
    log_crash("window", &text);
}

/// The end of crash.log, for the About dialog.
#[tauri::command]
fn read_crash_log() -> String {
    let t = fs::read_to_string(crash_log_path()).unwrap_or_default();
    let n = t.chars().count();
    t.chars().skip(n.saturating_sub(4000)).collect()
}

fn main() {
    resolve_startup();
    // a panic anywhere (also in a background thread or an async command) is written to crash.log, then handled as before
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let place = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let msg = info.payload().downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| info.payload().downcast_ref::<String>().cloned()).unwrap_or_default();
        let thread = std::thread::current().name().unwrap_or("?").to_string();
        log_crash("panic", &format!("{msg} at {place} in thread {thread}"));
        previous(info);
    }));
    if std::env::args().skip(1).any(|a| a == "--isolated") {
        #[cfg(target_os = "linux")]
        sweep_isolated();
        let p = std::env::temp_dir().join(format!("digterm-isolated-{}", std::process::id()));
        if create_private_dir(&p).is_ok() {
            let _ = ISOLATED.set(p);
        }
    }
    // WebKitGTK can leave ghost copies of the page while the window is dragged or resized under
    // native Wayland (seen on Fedora). Running through XWayland and disabling its GPU compositing
    // avoids that. Any value you set yourself (for example GDK_BACKEND=wayland) is respected.
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WAYLAND_DISPLAY").is_some() && std::env::var_os("GDK_BACKEND").is_none() {
            std::env::set_var("GDK_BACKEND", "x11");
        }
        for var in ["WEBKIT_DISABLE_DMABUF_RENDERER", "WEBKIT_DISABLE_COMPOSITING_MODE"] {
            if std::env::var_os(var).is_none() {
                std::env::set_var(var, "1");
            }
        }
    }
    let app = tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![startup_open, pty_spawn, pty_keep, pty_write, pty_resize, pty_close, pty_cwd, pty_usage, log_error, read_crash_log, pty_kill, cache_size, path_info, open_path, open_url, open_mailto, system_info, clipboard_read, backend_selftest, read_text_file, write_text_file, session_len, analyze_extend, home_dir, save_commands, save_report, save_layout, load_layout, runs_usage, cleanup_runs, autoclean, autocompress, drop_empty_runs, is_isolated, open_isolated, clear_temp, list_archive, clear_unpacked, delete_runs, list_runs, scan_run, analyze_open_run, analyze_open_ranges, analyze_severity, read_block, analyze_open, analyze_close, analyze_open_text, analyze_open_file, analyze_lines, analyze_lengths, analyze_groups, analyze_patterns, analyze_pattern_lines, analyze_search])
        .build(tauri::generate_context!())
        .expect("error while building Digterm");
    app.run(|app, event| {
        if let tauri::RunEvent::Exit = event {
            cleanup_on_exit(app);
        }
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn saved_output_cannot_fake_commands() {
        // one real command (markers with the secret), which prints markers that cannot have it
        let data = b"\x1b]133;A;tok\x07$ \x1b]133;B;tok\x07cat f\r\n\x1b]133;C;tok\x07\x1b]133;D;0\x07\x1b]133;C\x07x\n\x1b]133;D;0\x07\x1b]133;D;0;tok\x07";
        for saved in [Some("tok".to_string()), None] {
            let mut s = super::Scanner::for_history(saved);
            let mut lines = Vec::new();
            s.feed(data, 0, &mut |b| lines.push(b.lines));
            assert_eq!(lines, vec![1]);
        }
        // sessions saved before there were secrets still work
        let mut old = super::Scanner::for_history(None);
        let mut n = 0;
        old.feed(b"\x1b]133;A\x07$ \x1b]133;C\x07x\n\x1b]133;D;0\x07", 0, &mut |_| n += 1);
        assert_eq!(n, 1);
    }

    #[test]
    fn parse_stat_handles_names_with_spaces_and_parens() {
        assert_eq!(parse_stat("42 (bash) S 7 42 42 0 -1"), Some((7, "bash".into())));
        assert_eq!(parse_stat("43 (Web Content (x)) S 42 1 1 0"), Some((42, "Web Content (x)".into())));
        assert_eq!(parse_stat("garbage"), None);
    }

    use super::*;

    const A: &[u8] = b"\x1b]133;A\x07";
    const B: &[u8] = b"\x1b]133;B\x07";
    const C: &[u8] = b"\x1b]133;C\x07";

    fn cat(parts: &[&[u8]]) -> Vec<u8> {
        parts.concat()
    }

    fn d(code: &str) -> Vec<u8> {
        format!("\x1b]133;D;{code}\x07").into_bytes()
    }

    /// One command as the shell integration prints it: prompt, typed text, output, finish marker.
    fn command(typed: &str, output: &str, code: &str) -> Vec<u8> {
        cat(&[A, b"$ ", B, typed.as_bytes(), b"\r\n", C, output.as_bytes(), &d(code)])
    }

    type Row = (u32, u64, u64, u64, u64, u64, Option<i32>);

    fn scan(data: &[u8], chunk: usize) -> Vec<Row> {
        let mut sc = Scanner::new();
        let mut out = Vec::new();
        let mut base = 0u64;
        for part in data.chunks(chunk) {
            sc.feed(part, base, &mut |b| out.push((b.id, b.cmd_start, b.start, b.end, b.lines, 0, b.exit)));
            base += part.len() as u64;
        }
        out
    }

    #[test]
    fn scanner_drops_the_newline_before_powershell_output() {
        let data = b"\x1b]133;C;nl\x07\x1b[?25l\r\nhi\r\n\x1b]133;D;0\x07";
        let mut s = Scanner::new();
        let mut got = Vec::new();
        s.feed(data, 0, &mut |b| got.push(b));
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].lines, 1);
        assert_eq!(&data[got[0].start as usize..got[0].end as usize], b"hi\r\n");
    }

    #[test]
    fn keeping_a_temporary_run_follows_later_output() {
        let dir = std::env::temp_dir().join(format!("dt-keep-test-{}", std::process::id()));
        let (tmp, runs) = (dir.join("tmp"), dir.join("runs"));
        fs::create_dir_all(&tmp).unwrap();
        fs::create_dir_all(&runs).unwrap();
        let run = tmp.join("run-1-1.raw");
        fs::write(&run, "one\n").unwrap();
        fs::write(times_path(&run), "0\t1\n").unwrap();
        let kept = keep_files(&run, &runs).unwrap();
        fs::OpenOptions::new().append(true).open(&run).unwrap().write_all(b"two\n").unwrap();
        fs::remove_dir_all(&tmp).unwrap();
        assert_eq!(fs::read_to_string(&kept).unwrap(), "one\ntwo\n");
        assert!(times_path(&kept).is_file());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn scanner_finds_one_command() {
        let data = command("ls", "a\nb\n", "0");
        let rows = scan(&data, data.len());
        assert_eq!(rows.len(), 1);
        let (id, cmd_start, start, end, lines, _, exit) = rows[0];
        assert_eq!(id, 1);
        assert_eq!(exit, Some(0));
        assert_eq!(lines, 2);
        assert_eq!(&data[start as usize..end as usize], b"a\nb\n");
        assert_eq!(&data[cmd_start as usize..start as usize - C.len()], b"ls\r\n");
    }

    #[test]
    fn scanner_keeps_commands_pasted_together_as_one_block() {
        // bash prints a C marker for every pasted command, but only one D at the end
        let data = cat(&[A, b"$ ", B, b"echo 1\r\necho 2\r\n", C, b"1\n", C, b"2\n", C, b"3\n", &d("0")]);
        let rows = scan(&data, data.len());
        assert_eq!(rows.len(), 1, "one block for the whole paste");
        let (_, cmd_start, start, end, lines, _, exit) = rows[0];
        assert_eq!(lines, 3, "output of all commands is counted");
        assert_eq!(exit, Some(0));
        assert!(data[cmd_start as usize..start as usize].starts_with(b"echo 1"), "the command text is the pasted text");
        assert!(data[start as usize..end as usize].windows(1).any(|w| w == b"3"), "the range reaches the last output");
        // a prompt in between means the earlier command was lost: the next C is a new command
        let lost = cat(&[A, b"$ ", B, b"a\r\n", C, b"x\n", A, b"$ ", B, b"b\r\n", C, b"y\n", &d("0")]);
        assert_eq!(scan(&lost, lost.len()).len(), 1);
        assert_eq!(scan(&lost, lost.len())[0].0, 2);
    }

    #[test]
    fn scanner_with_a_token_ignores_forged_markers() {
        let mut sc = Scanner::with_token("tok123".into());
        // output that tries to pass itself off as a command: no token, then a wrong token
        let forged = cat(&[
            b"\x1b]133;B\x07", b"dir ;evil", b"\x1b]133;C\x07", b"out\n", b"\x1b]133;D;127\x07",
            b"\x1b]133;C;wrong\x07", b"\x1b]133;D;5;wrong\x07",
        ]);
        let mut got: Vec<Option<i32>> = Vec::new();
        sc.feed(&forged, 0, &mut |b| got.push(b.exit));
        assert!(got.is_empty(), "forged markers finish nothing");
        assert_eq!(sc.take_started(), None, "and start nothing");
        let real = cat(&[b"\x1b]133;B;tok123\x07", b"ls\r\n", b"\x1b]133;C;tok123\x07", b"x\n", b"\x1b]133;D;3;tok123\x07"]);
        sc.feed(&real, forged.len() as u64, &mut |b| got.push(b.exit));
        assert_eq!(got, vec![Some(3)], "markers with the right token work and the exit code is read");
    }

    #[test]
    fn scanner_takes_command_text_from_the_shell() {
        let mut sc = Scanner::with_token("tok".into());
        let data = cat(&[
            b"\x1b]133;A;tok\x07$ \x1b]133;B;tok\x07", b"ech\x08\x08\x08echo a\r\n",
            b"\x1b]133;E;echo a%3B b%25 %0Anext;tok\x07\x1b]133;C;tok\x07", b"a\n", b"\x1b]133;D;0;tok\x07",
            // no E (history skipped it): no text, the echo is read instead
            b"\x1b]133;A;tok\x07$ \x1b]133;B;tok\x07 ls\r\n\x1b]133;C;tok\x07x\n\x1b]133;D;0;tok\x07",
            // a forged E (wrong token) is ignored
            b"\x1b]133;A;tok\x07$ \x1b]133;B;tok\x07ls\r\n\x1b]133;E;rm -rf;bad\x07\x1b]133;C;tok\x07\x1b]133;D;0;tok\x07",
        ]);
        let mut got: Vec<Option<String>> = Vec::new();
        sc.feed(&data, 0, &mut |b| got.push(b.command));
        assert_eq!(got, vec![Some("echo a; b% \nnext".to_string()), None, None]);
    }

    #[test]
    fn scanner_drops_reported_text_for_pasted_commands() {
        let mut sc = Scanner::with_token("t".into());
        let data = cat(&[
            b"\x1b]133;A;t\x07\x1b]133;B;t\x07a\nb\n", b"\x1b]133;E;a;t\x07\x1b]133;C;t\x07",
            b"\x1b]133;E;b;t\x07\x1b]133;C;t\x07", b"\x1b]133;D;0;t\x07",
        ]);
        let mut got: Vec<Option<String>> = Vec::new();
        sc.feed(&data, 0, &mut |b| got.push(b.command));
        assert_eq!(got, vec![None], "one block, text from the echo of the whole paste");
    }

    #[test]
    fn utf16le_base64_matches_known_values() {
        assert_eq!(utf16le_base64("a"), "YQA=");
        assert_eq!(utf16le_base64("ab"), "YQBiAA==");
        assert_eq!(utf16le_base64("abc"), "YQBiAGMA");
        assert_eq!(utf16le_base64(""), "");
    }

    #[test]
    fn decode_cmd_handles_bad_escapes() {
        assert_eq!(decode_cmd(b"50%"), "50%");
        assert_eq!(decode_cmd(b"%zz%4"), "%zz%4");
        assert_eq!(decode_cmd(b"a%1Bb%07c"), "abc");
    }

    #[test]
    fn new_token_is_random_hex() {
        let (a, b) = (new_token(), new_token());
        assert_eq!(a.len(), 24);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn scanner_reports_a_command_that_is_still_running() {
        let mut sc = Scanner::new();
        let data = cat(&[A, b"$ ", B, b"sleep 5", b"\r\n", C, b"partial output"]);
        let mut finished = 0;
        sc.feed(&data, 0, &mut |_| finished += 1);
        assert_eq!(finished, 0);
        let (id, cmd_start, start) = sc.take_started().expect("a started command");
        assert_eq!(id, 1);
        assert_eq!(&data[cmd_start as usize..start as usize - C.len()], b"sleep 5\r\n");
        assert_eq!(sc.take_started(), None, "reported only once");
        // finishing it later still produces the normal block
        let mut ids = Vec::new();
        sc.feed(&d("0"), data.len() as u64, &mut |b| ids.push(b.id));
        assert_eq!(ids, vec![1]);
    }

    #[test]
    fn scanner_numbers_commands_and_keeps_exit_codes() {
        let data = [command("true", "", "0"), command("false", "boom\n", "1"), command("x", "", "130")].concat();
        let rows = scan(&data, data.len());
        let ids: Vec<u32> = rows.iter().map(|r| r.0).collect();
        let exits: Vec<Option<i32>> = rows.iter().map(|r| r.6).collect();
        assert_eq!(ids, vec![1, 2, 3]);
        assert_eq!(exits, vec![Some(0), Some(1), Some(130)]);
        assert_eq!(rows[0].4, 0);
        assert_eq!(rows[1].4, 1);
    }

    #[test]
    fn scanner_gives_same_result_for_any_chunk_size() {
        let data = [command("echo hi", "hi\n", "0"), command("seq 3", "1\n2\n3\n", "0")].concat();
        let whole = scan(&data, data.len());
        for size in [1, 2, 3, 5, 7, 64] {
            assert_eq!(scan(&data, size), whole, "chunk size {size}");
        }
    }

    #[test]
    fn scanner_accepts_string_terminator_and_missing_exit() {
        let data = cat(&[A, B, b"x\r\n", C, b"out\n", b"\x1b]133;D;7\x1b\\", A, B, b"y\r\n", C, b"\x1b]133;D\x07"]);
        let rows = scan(&data, data.len());
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].6, Some(7));
        assert_eq!(&data[rows[0].2 as usize..rows[0].3 as usize], b"out\n");
        assert_eq!(rows[1].6, None);
    }

    #[test]
    fn scanner_ignores_output_without_a_finished_command() {
        let data = cat(&[A, B, b"sleep 100\r\n", C, b"partial\n"]);
        assert!(scan(&data, data.len()).is_empty());
        // a finish marker with no start marker emits nothing and does not panic
        assert!(scan(&d("0"), 1).is_empty());
    }

    #[test]
    fn scanner_ignores_other_escape_sequences() {
        let data = cat(&[A, B, b"ls\r\n", C, b"\x1b[31mred\x1b[0m\n", b"\x1b]0;title\x07", &d("0")]);
        let rows = scan(&data, 3);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].4, 1);
        assert_eq!(rows[0].6, Some(0));
    }

    #[test]
    fn strip_ansi_removes_colors_and_titles() {
        assert_eq!(strip_ansi(b"\x1b[1;31mred\x1b[0m text"), "red text");
        assert_eq!(strip_ansi(b"\x1b]0;title\x07x"), "x");
        assert_eq!(strip_ansi(b"\x1b]0;title\x1b\\x"), "x");
        assert_eq!(strip_ansi(b"\x1b]133;A\x07$ "), "$ ");
    }

    #[test]
    fn strip_ansi_keeps_final_text_of_carriage_return_rewrites() {
        assert_eq!(strip_ansi(b"10%\r50%\r100%\nnext"), "100%\nnext");
        assert_eq!(strip_ansi(b"a\r\nb\r\n"), "a\nb\n");
    }

    #[test]
    fn strip_ansi_drops_sequences_with_intermediate_bytes() {
        assert_eq!(strip_ansi(b"a\x1b(B\x1b[mb"), "ab"); // what tput sgr0 prints
        assert_eq!(strip_ansi(b"a\x1b(0b\x1b#8c"), "abc");
    }

    #[test]
    fn scanner_keeps_command_when_an_osc_never_ends() {
        let mut sc = Scanner::new();
        let mut out = Vec::new();
        let data = b"\x1b]133;C\x07out\n\x1b]0;title\x1b]133;D;0\x07";
        sc.feed(data, 0, &mut |b| out.push(b));
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn number_folding_survives_control_bytes_in_text() {
        let a = tokenize("a \u{1} b");
        let b = tokenize("a 5 b");
        assert_ne!(shape_key(&a), shape_key(&b));
        let mut run = Run::new(0, shape_key(&b), &b);
        run.add(&a); // must not panic
    }

    #[test]
    fn exit_typed_on_purpose_is_not_a_crash() {
        assert!(is_deliberate_exit("exit"));
        assert!(is_deliberate_exit(" exit 3 \n"));
        assert!(is_deliberate_exit("logout"));
        assert!(!is_deliberate_exit("set -e; false"));
        assert!(!is_deliberate_exit("exits"));
        assert!(!is_deliberate_exit(""));
    }

    #[test]
    fn strip_ansi_survives_truncated_input() {
        assert_eq!(strip_ansi(b"ab\x1b"), "ab");
        assert_eq!(strip_ansi(b"ab\x1b["), "ab");
        assert_eq!(strip_ansi(b"ab\x1b]0;never ends"), "ab");
        assert_eq!(strip_ansi(b""), "");
        assert!(strip_ansi(b"ok \xff\xfe").starts_with("ok "));
    }

    fn toks(line: &str) -> Vec<(bool, String)> {
        tokenize(line)
            .iter()
            .map(|t| match t {
                Tok::Text(s) => (false, s.to_string()),
                Tok::Num(s) => (true, s.to_string()),
            })
            .collect()
    }

    fn nums(line: &str) -> Vec<String> {
        toks(line).into_iter().filter(|t| t.0).map(|t| t.1).collect()
    }

    #[test]
    fn tokenize_splits_standalone_numbers() {
        assert_eq!(
            toks("item 12 of 40"),
            vec![
                (false, "item ".to_string()),
                (true, "12".to_string()),
                (false, " of ".to_string()),
                (true, "40".to_string()),
                (false, String::new())
            ]
        );
        assert_eq!(nums("5"), vec!["5"]);
        assert_eq!(nums("no digits here"), Vec::<String>::new());
    }

    #[test]
    fn tokenize_keeps_digits_glued_to_letters_literal() {
        assert!(nums("/dev/sda1").is_empty());
        assert!(nums("v2 build").is_empty());
        assert!(nums("a_1 b_22").is_empty());
        assert!(nums("0xdeadbeef 3f").is_empty());
        assert_eq!(nums("sda1 42"), vec!["42"]);
    }

    #[test]
    fn tokenize_limits_number_length_and_handles_unicode() {
        assert_eq!(nums("n 123456789012345678 x"), vec!["123456789012345678"]); // 18 digits
        assert!(nums("n 1234567890123456789 x").is_empty()); // 19 digits would not fit an i64 safely
        assert_eq!(nums("größe 7 äö 8"), vec!["7", "8"]);
    }

    #[test]
    fn pattern_of_replaces_numbers() {
        assert_eq!(pattern_of("item 12 of 40"), "item # of #");
        assert_eq!(pattern_of("item 13 of 40"), pattern_of("item 12 of 40"));
        assert_ne!(pattern_of("sda1"), pattern_of("sda2"));
    }

    /// Runs `f` on an Analysis built from `text` (a real temp file, as in the app).
    fn with_analysis<T>(text: &str, f: impl FnOnce(&Analysis) -> T) -> T {
        static N: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("digterm-test-{}-{}.txt", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        fs::write(&path, text).unwrap();
        let len = text.len() as u64;
        let starts = index_file(&path, 0, len).unwrap();
        let a = Analysis { path: path.clone(), starts, end: len, ends: None };
        let out = f(&a);
        let _ = fs::remove_file(&path);
        out
    }

    fn groups_of(text: &str) -> Vec<(u64, u64, Option<String>)> {
        with_analysis(text, |a| group_fields(a).unwrap().into_iter().map(|g| (g.first, g.count, g.summary)).collect())
    }

    #[test]
    fn group_fields_folds_lines_that_differ_in_one_word() {
        let g = groups_of("user alice logged in\nuser bob logged in\nuser carol logged in\nsomething else entirely now\n");
        assert_eq!(g.len(), 1);
        assert_eq!((g[0].0, g[0].1), (0, 3));
        let s = g[0].2.clone().expect("a summary for lines with a varying word");
        assert!(s.starts_with("user "), "{s}");
        assert!(s.ends_with(" logged in"), "{s}");
    }

    #[test]
    fn group_fields_reports_exact_repeats_without_summary() {
        let g = groups_of("same line\nsame line\nother\n");
        assert_eq!(g, vec![(0, 2, None)]);
    }

    #[test]
    fn group_fields_does_not_group_unrelated_lines() {
        assert!(groups_of("a b\nc d\ne f\n").is_empty());
        assert!(groups_of("one two three\nonly two\n").is_empty());
        assert!(groups_of("").is_empty());
    }

    #[test]
    fn block_repeats_finds_back_to_back_blocks() {
        // x [A B A B] y  -> block of 2, twice, starting at line 1
        assert_eq!(block_repeats(&[9, 1, 2, 1, 2, 8]), vec![(1, 2, 2)]);
        // A B C D A B C D -> one block of 4 rather than two blocks of 2
        assert_eq!(block_repeats(&[1, 2, 3, 4, 1, 2, 3, 4]), vec![(0, 4, 2)]);
        // A B A B A B -> 3 repeats of 2
        assert_eq!(block_repeats(&[1, 2, 1, 2, 1, 2]), vec![(0, 2, 3)]);
    }

    #[test]
    fn block_repeats_ignores_single_line_repeats_and_unique_lines() {
        assert!(block_repeats(&[1, 1, 1, 1]).is_empty());
        assert!(block_repeats(&[1, 2, 3, 4, 5]).is_empty());
        assert!(block_repeats(&[]).is_empty());
    }

    #[test]
    fn archive_tools_depend_on_the_file_type() {
        assert_eq!(archive_tools("/x/a.ZIP")[0].0, "bsdtar");
        assert_eq!(archive_tools("/x/a.7z")[0].0, "7z");
        assert_eq!(archive_tools("/x/a.tar.gz")[0], ("tar", vec!["-tvf"]));
    }

    #[test]
    fn group_minutes_folds_lines_of_the_same_minute() {
        let text = "[i] 2026-11-17T19:16:05.1Z a\n2026-11-17T19:16:06Z b\n  at trace\n2026-11-17T19:17:00Z c\nplain\n2026-11-17T19:18:00Z d\n";
        let g = with_analysis(text, |a| group_minutes(a).unwrap());
        assert_eq!(g.len(), 2, "single-line minute is not a group");
        assert_eq!((g[0].first, g[0].count), (0, 3));
        assert_eq!(g[0].summary.as_deref(), Some("2026-11-17T19:16  ▸  a"));
        assert_eq!((g[1].first, g[1].count), (3, 2));
        assert_eq!(minute_key("no stamp here"), None);
        assert_eq!(minute_key("x 2026-11-17 19:16:05 y").unwrap().0, "2026-11-17 19:16");
    }

    #[test]
    fn group_blocks_folds_repeated_blocks_and_can_ignore_numbers() {
        let text = "start\nGET /a 200\ndone 1\nGET /a 200\ndone 2\nend\n";
        let exact = with_analysis(text, |a| group_blocks(a, false).unwrap().len());
        assert_eq!(exact, 0);
        let g = with_analysis(text, |a| group_blocks(a, true).unwrap());
        assert_eq!(g.len(), 1);
        assert_eq!((g[0].first, g[0].count), (1, 4));
        assert!(g[0].summary.as_deref().unwrap().starts_with("⟲ 2-line block × 2: GET /a 200"));
    }

    #[test]
    fn system_info_parsers_read_linux_files() {
        assert_eq!(os_release_name("NAME=Fedora\nPRETTY_NAME=\"Fedora Linux 44 (Workstation)\"\n").as_deref(), Some("Fedora Linux 44 (Workstation)"));
        assert_eq!(cpu_model("processor\t: 0\nmodel name\t: AMD Ryzen 7 5800X 8-Core Processor\n").as_deref(), Some("AMD Ryzen 7 5800X 8-Core Processor"));
        assert_eq!(mem_total("MemTotal:       16777216 kB\nMemFree: 1 kB\n").as_deref(), Some("16.0 GB"));
        let lspci = "00:00.0 Host bridge: Intel Corp\n01:00.0 VGA compatible controller: NVIDIA Corporation GA104 [GeForce RTX 3070] (rev a1)\n";
        assert_eq!(gpu_names(lspci), vec!["NVIDIA Corporation GA104 [GeForce RTX 3070]".to_string()]);
        assert!(gpu_names("").is_empty());
        assert_eq!(chipset_models("Graphics/Displays:\n  Apple M1:\n    Chipset Model: Apple M1\n    Type: GPU\n"), vec!["Apple M1".to_string()]);
        assert_eq!(cpu_model("nothing"), None);
    }

    #[test]
    fn text_files_can_be_read_and_saved_safely() {
        let base = std::env::temp_dir().join(format!("digterm-test-edit-{}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        let f = base.join("note.txt");
        fs::write(&f, "one\ntwo\n").unwrap();
        let read = read_text_limited(&f, 1024).unwrap();
        assert_eq!(read.text, "one\ntwo\n");
        // a normal save works and returns a stamp that allows the next save
        let stamp = write_text_checked(&f, "one\nTWO\n", &read.stamp).unwrap();
        assert_eq!(fs::read_to_string(&f).unwrap(), "one\nTWO\n");
        assert!(write_text_checked(&f, "again\n", &stamp).is_ok());
        // an old stamp (the file changed since it was read) is refused and nothing is written
        fs::write(&f, "changed elsewhere, longer\n").unwrap();
        assert!(write_text_checked(&f, "mine\n", &stamp).is_err());
        assert_eq!(fs::read_to_string(&f).unwrap(), "changed elsewhere, longer\n");
        // too large, not text, missing
        assert!(read_text_limited(&f, 3).is_err());
        fs::write(&f, [0xffu8, 0xfe, 0x00]).unwrap();
        assert!(read_text_limited(&f, 1024).is_err());
        assert!(read_text_limited(&base.join("missing.txt"), 1024).is_err());
        let left: Vec<_> = fs::read_dir(&base).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(left, vec!["note.txt".to_string()], "no temporary file is left behind");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn extend_analysis_follows_a_growing_file() {
        let path = std::env::temp_dir().join(format!("digterm-test-follow-{}.txt", std::process::id()));
        fs::write(&path, "a\nb").unwrap(); // the last line is not finished yet
        let first = Analysis { path: path.clone(), starts: index_file(&path, 0, 3).unwrap(), end: 3, ends: None };
        assert_eq!(first.read(0, 9).unwrap(), vec!["a", "b"]);
        fs::write(&path, "a\nbc\nd\n").unwrap();
        let grown = extend_analysis(&first, 7).unwrap();
        assert_eq!(grown.read(0, 9).unwrap(), vec!["a", "bc", "d"], "the unfinished line continues, new lines are added");
        let whole = index_file(&path, 0, 7).unwrap();
        assert_eq!(grown.starts, whole, "extending gives the same index as indexing everything at once");
        // a complete last line: new bytes start a new line
        fs::write(&path, "a\nbc\nd\ne").unwrap();
        let more = extend_analysis(&grown, 8).unwrap();
        assert_eq!(more.read(0, 9).unwrap(), vec!["a", "bc", "d", "e"]);
        // the final end can be earlier than the last poll (trailing prompt bytes are cut off again)
        let cut = extend_analysis(&more, 7).unwrap();
        assert_eq!(cut.read(0, 9).unwrap(), vec!["a", "bc", "d"]);
        assert_eq!(cut.starts, index_file(&path, 0, 7).unwrap());
        // nothing in the file yet, then some output
        let empty = Analysis { path: path.clone(), starts: LineStarts::new(), end: 0, ends: None };
        assert_eq!(extend_analysis(&empty, 3).unwrap().read(0, 9).unwrap(), vec!["a", "b"]);
        // views made of several ranges cannot follow
        let gapped = Analysis { path: path.clone(), starts: vec![0].into(), end: 2, ends: Some(vec![2]) };
        assert!(extend_analysis(&gapped, 5).is_err());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn has_word_matches_whole_words_only() {
        assert!(has_word("build failed: x", "failed"));
        assert!(has_word("error", "error"));
        assert!(has_word("an error.", "error"));
        assert!(!has_word("errors found", "error"));
        assert!(!has_word("no_error_here", "error"));
        assert!(!has_word("terror", "error"));
        assert!(has_word("terror and error", "error"));
        assert!(has_word("segmentation fault (core dumped)", "core dumped"));
        assert!(!has_word("anything", ""));
        assert!(has_word("fehler: größe fehler", "fehler"));
    }

    #[test]
    fn looks_like_text_tells_text_from_binary() {
        let dir = std::env::temp_dir();
        let t = dir.join(format!("digterm-test-text-{}.txt", std::process::id()));
        let b = dir.join(format!("digterm-test-bin-{}.bin", std::process::id()));
        fs::write(&t, "hello\nwörld\n").unwrap();
        fs::write(&b, [0x89u8, b'P', b'N', b'G', 0, 1, 2]).unwrap();
        assert!(looks_like_text(&t));
        assert!(!looks_like_text(&b));
        assert!(!looks_like_text(&dir.join("digterm-does-not-exist")));
        let _ = fs::remove_file(&t);
        let _ = fs::remove_file(&b);
    }

    #[test]
    fn terminal_safe_bytes_rejects_control_characters() {
        assert!(terminal_safe_bytes("plain text\twith a tab\r\nand wörds\n".as_bytes()));
        assert!(!terminal_safe_bytes(b"colored \x1b[31mred\x1b[0m"), "escape sequences");
        assert!(!terminal_safe_bytes(b"ring\x07"), "bell");
        assert!(!terminal_safe_bytes(b"shift\x0eout"), "shift-out switches the character set");
        assert!(!terminal_safe_bytes(b"del\x7f"));
        assert!(!terminal_safe_bytes("c1 control \u{9b}".as_bytes()), "C1 controls such as CSI");
        assert!(terminal_safe_bytes("ü \u{a0} é".as_bytes()), "other non-ASCII text is fine");
    }

    #[test]
    fn path_info_classifies_names() {
        let base = std::env::temp_dir().join(format!("digterm-test-paths-{}", std::process::id()));
        fs::create_dir_all(base.join("sub")).unwrap();
        fs::write(base.join("a.log"), "x\n").unwrap();
        fs::write(base.join("p.bin"), [0u8, 1, 2]).unwrap();
        let cwd = Some(base.to_string_lossy().into_owned());
        let names: Vec<String> = ["sub", "a.log", "p.bin", "nope"].iter().map(|s| s.to_string()).collect();
        let kinds: Vec<&str> = path_info(cwd.clone(), names).iter().map(|i| i.kind).collect();
        assert_eq!(kinds, vec!["dir", "text", "file", ""]);
        fs::write(base.join("color.log"), "ok \x1b[31mred\x1b[0m\n").unwrap();
        let info = path_info(cwd.clone(), vec!["a.log".into(), "color.log".into()]);
        assert!(info[0].safe && !info[1].safe && info[1].kind == "text", "a text file with escape codes is text but not safe to cat");
        assert!(path_info(None, vec!["relative".into()])[0].kind.is_empty());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::write(base.join("tool.sh"), "#!/bin/sh\n").unwrap();
            fs::set_permissions(base.join("tool.sh"), fs::Permissions::from_mode(0o755)).unwrap();
            let info = path_info(cwd.clone(), vec!["tool.sh".into(), "a.log".into()]);
            assert!(info[0].exec && !info[1].exec, "the executable permission is reported");
        }
        #[cfg(unix)]
        {
            fs::write(base.join("a\u{3}b"), "x\n").unwrap();
            assert_eq!(path_info(cwd.clone(), vec!["a\u{3}b".into()])[0].kind, "", "names with control characters are not offered");
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn parse_startup_reads_the_command_line() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(parse_startup(&a(&[])), Startup::Nothing);
        assert_eq!(parse_startup(&a(&["-"])), Startup::Stdin);
        assert_eq!(parse_startup(&a(&["build.log"])), Startup::File("build.log".into()));
        assert_eq!(parse_startup(&a(&["--gtk-flag", "x.log"])), Startup::File("x.log".into()));
        assert_eq!(parse_startup(&a(&["--gtk-flag"])), Startup::Nothing);
        assert_eq!(parse_startup(&a(&["-psn_0_1234"])), Startup::Nothing);
    }

    #[test]
    fn index_file_finds_line_starts_across_chunk_edges() {
        let dir = std::env::temp_dir().join(format!("digterm-idx-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("t.raw");
        let mut text = String::new();
        for i in 0..400_000 {
            text.push_str(&format!("line {i}\n"));
        }
        fs::write(&p, &text).unwrap();
        let starts = index_file(&p, 0, text.len() as u64).unwrap();
        assert_eq!(starts.len(), 400_000);
        assert_eq!(starts.get(1), 7);
        assert_eq!(starts.get(starts.len() - 1), (text.len() - "line 399999\n".len()) as u64);
        // a range that ends without a newline, and one that ends right after one
        assert_eq!(index_file(&p, 0, 10).unwrap(), vec![0, 7]);
        assert_eq!(index_file(&p, 0, 7).unwrap(), vec![0]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn analysis_reads_contiguous_lines() {
        with_analysis("one\ntwo\nthree", |a| {
            assert_eq!(a.starts.len(), 3);
            assert_eq!(a.read(0, 3).unwrap(), vec!["one", "two", "three"]);
            assert_eq!(a.read(1, 2).unwrap(), vec!["two"]);
            assert_eq!(a.read(2, 99).unwrap(), vec!["three"]);
            assert!(a.read(3, 3).unwrap().is_empty());
        });
    }

    #[test]
    fn analysis_reads_lines_from_separate_ranges() {
        // "AAA\n" and "BBB\n" with a prompt and typed command between them that must not appear
        with_analysis("AAA\n$ ls\nBBB\n", |a| {
            let gapped = Analysis { path: a.path.clone(), starts: vec![0, 9].into(), end: 13, ends: Some(vec![4, 13]) };
            assert_eq!(gapped.read(0, 2).unwrap(), vec!["AAA", "BBB"]);
            assert_eq!(gapped.read(1, 2).unwrap(), vec!["BBB"]);
        });
    }

    #[test]
    fn plan_cleanup_applies_age_and_size_rules_and_spares_open_files() {
        // (size, age in seconds, in use)
        let f = [(100, 10, false), (100, 500, false), (100, 900, true), (100, 300, false)];
        assert_eq!(plan_cleanup(&f, 0, 0, false), Vec::<usize>::new());
        assert_eq!(plan_cleanup(&f, 400, 0, false), vec![1]); // only the closed file older than 400 s
        assert_eq!(plan_cleanup(&f, 0, 250, false), vec![1, 3]); // oldest closed first, stops once under the limit
        assert_eq!(plan_cleanup(&f, 0, 250, true), vec![0, 1, 3]); // "whole": every closed file
        assert_eq!(plan_cleanup(&f, 400, 250, false), vec![1, 3]); // age rule first, then size
        assert_eq!(plan_cleanup(&[(500, 1, true)], 0, 100, true), Vec::<usize>::new()); // an open file is never removed
        assert_eq!(plan_cleanup(&f, 0, 1000, false), Vec::<usize>::new()); // under the limit: nothing
    }

    #[test]
    fn run_is_empty_only_for_small_files_without_commands() {
        let dir = std::env::temp_dir().join(format!("digterm-empty-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let empty = dir.join("a.raw");
        fs::write(&empty, b"\x1b]133;A;t\x07$ \x1b]133;B;t\x07\r\n").unwrap();
        assert!(run_is_empty(&empty));
        let used = dir.join("b.raw");
        fs::write(&used, b"\x1b]133;C\x07hi\r\n\x1b]133;D;0\x07").unwrap();
        assert!(!run_is_empty(&used));
        let big = dir.join("c.raw");
        fs::write(&big, vec![b'x'; 70_000]).unwrap();
        assert!(!run_is_empty(&big));
        assert!(!run_is_empty(&dir.join("missing.raw")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn plan_compress_applies_age_and_size_rules() {
        // (size, age in seconds, in use, already packed)
        let f = [(100, 5000, false, false), (100, 9000, false, false), (100, 9000, true, false), (100, 100, false, false), (100, 9000, false, true)];
        assert_eq!(plan_compress(&f, 0, 0), Vec::<usize>::new());
        assert_eq!(plan_compress(&f, 6000, 0), vec![1]); // old enough, closed, not packed
        assert_eq!(plan_compress(&f, 1000, 0), vec![0, 1]); // a file in use, a young file and a packed one are skipped
        assert_eq!(plan_compress(&f, 0, 350), vec![1]); // plain files add up to 400: the oldest closed one first, 300 left is enough
        assert_eq!(plan_compress(&f, 0, 250), vec![0, 1]); // two are needed
        assert_eq!(plan_compress(&f, 0, 100), vec![0, 1]); // still over the limit, but nothing else may be packed
        assert_eq!(plan_compress(&f, 0, 10_000), Vec::<usize>::new());
    }

    #[test]
    fn gzip_roundtrip_and_pack_run_keep_content_and_age() {
        let dir = std::env::temp_dir().join(format!("digterm-gz-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("run-1-1.raw");
        let text: Vec<u8> = (0..20_000).flat_map(|i| format!("line {i} 2026-11-17T19:16:05Z [DEBUG]: hello\r\n").into_bytes()).collect();
        fs::write(&src, &text).unwrap();
        let old = SystemTime::now() - Duration::from_secs(86_400 * 3);
        fs::OpenOptions::new().write(true).open(&src).unwrap().set_modified(old).unwrap();
        let packed = pack_run(&src).expect("packed");
        assert!(!src.exists(), "the original is removed after packing");
        let gz = dir.join("run-1-1.raw.gz");
        assert_eq!(fs::metadata(&gz).unwrap().len(), packed);
        assert!(packed < text.len() as u64 / 4, "text compresses well");
        let age = SystemTime::now().duration_since(fs::metadata(&gz).unwrap().modified().unwrap()).unwrap().as_secs();
        assert!(age > 86_400 * 2, "the file keeps its old modification time");
        let back = dir.join("back.raw");
        gunzip_file(&gz, &back).unwrap();
        assert_eq!(fs::read(&back).unwrap(), text);
        assert!(is_run_name("run-1-1.raw") && is_run_name("run-1-1.raw.gz") && !is_run_name("run-1-1.raw.gz.tmp") && !is_run_name("notes.raw"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn is_runnable_flags_programs_and_scripts_only() {
        for name in ["a.exe", "B.BAT", "x.sh", "app.desktop", "tool.AppImage", "s.ps1", "link.lnk"] {
            assert!(is_runnable(Path::new(name)), "{name}");
        }
        for name in ["notes.txt", "photo.png", "dir", "Makefile", "report.pdf", "log.raw"] {
            assert!(!is_runnable(Path::new(name)), "{name}");
        }
    }

    #[test]
    fn line_starts_stay_correct_across_the_4_gb_switch() {
        let mut s = LineStarts::new();
        assert!(s.is_empty());
        for p in [100u64, 107, 4_000_000_000, 4_294_967_395] {
            s.push(p); // the last one is exactly 4 GB after the first: still small
        }
        assert!(matches!(s, LineStarts::Small { .. }));
        s.push(4_294_967_396); // one more byte than a 4-byte distance holds: switches to plain offsets
        assert!(matches!(s, LineStarts::Big(_)));
        assert_eq!(s, vec![100, 107, 4_000_000_000, 4_294_967_395, 4_294_967_396]);
        s.keep_below(4_000_000_000);
        assert_eq!(s, vec![100, 107]);
        s.keep_below(0);
        assert_eq!(s.len(), 0);
        let mut t: LineStarts = vec![5, 9, 20].into();
        t.keep_below(20);
        assert_eq!(t, vec![5, 9]);
        t.push(30);
        assert_eq!((t.get(0), t.get(2)), (5, 30));
        assert_eq!(t.iter().collect::<Vec<_>>(), vec![5, 9, 30]);
    }

    #[test]
    fn start_times_are_read_back_and_removed_with_the_run() {
        let dir = std::env::temp_dir().join(format!("dt-times-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let run = dir.join("run-5-1.raw");
        assert_eq!(times_path(&run).file_name().unwrap(), "run-5-1.times");
        assert_eq!(times_path(&dir.join("run-5-1.raw.gz")), times_path(&run), "a packed run keeps the same times file");
        fs::write(times_path(&run), "10\t1700000000000\nbad line\n99\t1700000001000\n").unwrap();
        let m = read_times(&run);
        assert_eq!(m.get(&10), Some(&1_700_000_000_000));
        assert_eq!(m.get(&99), Some(&1_700_000_001_000));
        assert_eq!(m.len(), 2);
        remove_sidecars(&run);
        assert!(read_times(&run).is_empty() && !times_path(&run).exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn layout_is_saved_with_a_backup() {
        let dir = std::env::temp_dir().join(format!("digterm-layout-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(super::read_layouts(&dir).is_empty());
        super::write_layout(&dir, "{\"n\":1}").unwrap();
        super::write_layout(&dir, "{\"n\":2}").unwrap();
        assert_eq!(super::read_layouts(&dir), vec!["{\"n\":2}".to_string(), "{\"n\":1}".to_string()]);
        // a damaged file does not take the backup's place
        std::fs::write(dir.join("layout.json"), "{\"n\":").unwrap();
        super::write_layout(&dir, "{\"n\":3}").unwrap();
        assert_eq!(super::read_layouts(&dir), vec!["{\"n\":3}".to_string(), "{\"n\":1}".to_string()]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
