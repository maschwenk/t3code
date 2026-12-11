#![cfg_attr(
    not(any(target_os = "linux", target_os = "macos")),
    allow(dead_code, unused_imports)
)]

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::ffi::CStr;
use std::time::Instant;

use crate::{
    MAX_PROCESS_NAME_BYTES, PROTOCOL_VERSION, select_tracked_pids, truncate_utf8, unix_time_ms,
};

/// T3 sets this on every agent process it starts; children inherit it.
const THREAD_ID_ASSIGNMENT: &CStr = c"T3CODE_THREAD_ID=";
/// Longer values are not thread ids; a truncated one would be a wrong id.
const MAX_THREAD_ID_BYTES: usize = 1_024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadUsageProcess {
    pub pid: u32,
    pub ppid: u32,
    pub start_time_ms: u64,
    pub name: String,
    pub thread_id: Option<String>,
    pub cpu_time_ms: u64,
    pub child_cpu_time_ms: u64,
    pub footprint_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadUsageEvent<'a> {
    pub version: u32,
    #[serde(rename = "type")]
    pub event_type: &'static str,
    pub request_id: &'a str,
    pub sampled_at_unix_ms: u64,
    pub collection_duration_micros: u64,
    pub scanned_process_count: usize,
    pub processes: Vec<ThreadUsageProcess>,
}

/// Start time in the platform's own unit plus the short name. An exec keeps the
/// pid and start time but usually changes the name, and may change the environment.
type Identity = (u64, [u8; 16]);

struct Row {
    pid: u32,
    ppid: u32,
    identity: Identity,
    start_time_ms: u64,
    /// Own and reaped-children CPU time, which `/proc/<pid>/stat` already carries.
    #[cfg(target_os = "linux")]
    cpu_times_ms: (u64, u64),
}

struct Usage {
    cpu_time_ms: u64,
    child_cpu_time_ms: u64,
    footprint_bytes: u64,
}

struct CachedThreadId {
    identity: Identity,
    thread_id: Option<String>,
    /// argv[0]'s file name, read only when the short name is a bare version number.
    display_name: Option<String>,
}

/// Claude Code runs from a binary named after its version, such as `2.1.327`.
fn is_version_name(name: &[u8]) -> bool {
    name.first().is_some_and(u8::is_ascii_digit)
        && name.contains(&b'.')
        && name
            .iter()
            .all(|byte| byte.is_ascii_digit() || *byte == b'.')
}

fn command_file_name(argv0: &[u8]) -> Option<String> {
    let name = argv0.rsplit(|&byte| byte == b'/').next()?;
    (!name.is_empty()).then(|| String::from_utf8_lossy(name).into_owned())
}

fn short_name_bytes(identity: &Identity) -> &[u8] {
    let len = identity.1.iter().position(|&byte| byte == 0);
    &identity.1[..len.unwrap_or(identity.1.len())]
}

#[derive(Default)]
pub struct ThreadUsageCollector {
    /// Each live process's variable, read once per process: reads cost a syscall each.
    thread_ids: HashMap<u32, CachedThreadId>,
    #[cfg(target_os = "linux")]
    clock: Option<platform::Clock>,
}

impl ThreadUsageCollector {
    pub fn sample<'a>(&mut self, request_id: &'a str) -> ThreadUsageEvent<'a> {
        let started = Instant::now();
        let (processes, scanned_process_count) = self.collect();
        ThreadUsageEvent {
            version: PROTOCOL_VERSION,
            event_type: "threadUsage",
            request_id,
            sampled_at_unix_ms: unix_time_ms(),
            collection_duration_micros: started.elapsed().as_micros() as u64,
            scanned_process_count,
            processes,
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn collect(&mut self) -> (Vec<ThreadUsageProcess>, usize) {
        (Vec::new(), 0)
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn collect(&mut self) -> (Vec<ThreadUsageProcess>, usize) {
        #[cfg(target_os = "linux")]
        let rows = platform::list(self.clock.get_or_insert_with(platform::Clock::read));
        #[cfg(target_os = "macos")]
        let rows = platform::list();

        let mut previous = std::mem::take(&mut self.thread_ids);
        self.thread_ids.reserve(rows.len());
        let mut reader = platform::EnvironmentReader::default();
        let mut roots = HashSet::new();
        for row in &rows {
            let cached = match previous.remove(&row.pid) {
                Some(cached) if cached.identity == row.identity => cached,
                _ => {
                    let thread_id = reader.thread_id(row.pid);
                    let display_name = (thread_id.is_some()
                        && is_version_name(short_name_bytes(&row.identity)))
                    .then(|| reader.argv0(row.pid).as_deref().and_then(command_file_name))
                    .flatten();
                    CachedThreadId {
                        identity: row.identity,
                        thread_id,
                        display_name,
                    }
                }
            };
            if cached.thread_id.is_some() {
                roots.insert(row.pid);
            }
            self.thread_ids.insert(row.pid, cached);
        }

        let tree = rows
            .iter()
            .map(|row| (row.pid, row.ppid, row.start_time_ms))
            .collect::<Vec<_>>();
        let included = select_tracked_pids(&tree, &roots);
        let mut processes = rows
            .iter()
            .filter(|row| included.contains(&row.pid))
            .filter_map(|row| {
                let usage = platform::usage(row)?;
                let cached = self.thread_ids.get(&row.pid);
                let name = cached
                    .and_then(|cached| cached.display_name.clone())
                    .unwrap_or_else(|| {
                        String::from_utf8_lossy(short_name_bytes(&row.identity)).into_owned()
                    });
                Some(ThreadUsageProcess {
                    pid: row.pid,
                    ppid: row.ppid,
                    start_time_ms: row.start_time_ms,
                    name: truncate_utf8(name, MAX_PROCESS_NAME_BYTES),
                    thread_id: cached.and_then(|cached| cached.thread_id.clone()),
                    cpu_time_ms: usage.cpu_time_ms,
                    child_cpu_time_ms: usage.child_cpu_time_ms,
                    footprint_bytes: usage.footprint_bytes,
                })
            })
            .collect::<Vec<_>>();
        processes.sort_by_key(|process| process.pid);
        (processes, rows.len())
    }
}

fn thread_id_from_bytes(value: &[u8]) -> Option<String> {
    (!value.is_empty() && value.len() <= MAX_THREAD_ID_BYTES)
        .then(|| String::from_utf8_lossy(value).into_owned())
}

fn short_name(name: &[u8]) -> [u8; 16] {
    let mut short = [0; 16];
    let len = name.len().min(short.len());
    short[..len].copy_from_slice(&name[..len]);
    short
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{Row, THREAD_ID_ASSIGNMENT, Usage, short_name, thread_id_from_bytes};
    use std::ffi::{CStr, c_char, c_int, c_long, c_void};

    #[repr(C)]
    #[derive(Default)]
    struct ProcessUsage {
        cpu_time_ns: u64,
        child_cpu_time_ns: u64,
        footprint_bytes: u64,
    }

    unsafe extern "C" {
        fn t3_process_identities(
            context: *mut c_void,
            visit: extern "C" fn(*mut c_void, i32, i32, i32, i64, *const c_char),
        ) -> i32;
        fn t3_args_max() -> usize;
        fn t3_process_env_value(
            pid: c_int,
            assignment: *const c_char,
            buffer: *mut c_char,
            capacity: usize,
            value_offset: *mut usize,
        ) -> c_long;
        fn t3_process_usage(pid: c_int, out: *mut ProcessUsage) -> c_int;
        fn t3_process_argv0(
            pid: c_int,
            buffer: *mut c_char,
            capacity: usize,
            value_offset: *mut usize,
        ) -> c_long;
    }

    extern "C" fn visit(
        context: *mut c_void,
        pid: i32,
        ppid: i32,
        _pgid: i32,
        start_time_micros: i64,
        name: *const c_char,
    ) {
        // The C function calls back synchronously with the vector passed by list().
        let rows = unsafe { &mut *context.cast::<Vec<Row>>() };
        let start_time_micros = u64::try_from(start_time_micros).unwrap_or(0);
        rows.push(Row {
            pid: pid as u32,
            ppid: u32::try_from(ppid).unwrap_or(0),
            identity: (
                start_time_micros,
                short_name(unsafe { CStr::from_ptr(name) }.to_bytes()),
            ),
            start_time_ms: start_time_micros / 1_000,
        });
    }

    pub fn list() -> Vec<Row> {
        let mut rows = Vec::<Row>::new();
        if unsafe { t3_process_identities((&raw mut rows).cast(), visit) } != 0 {
            rows.clear();
        }
        rows
    }

    /// Holds a kern.argmax buffer, allocated on the first read of a sample.
    #[derive(Default)]
    pub struct EnvironmentReader {
        buffer: Vec<u8>,
    }

    impl EnvironmentReader {
        /// Other users' processes fail with EINVAL or EPERM and read as none.
        pub fn thread_id(&mut self, pid: u32) -> Option<String> {
            if self.buffer.is_empty() {
                self.buffer = vec![0; unsafe { t3_args_max() }];
            }
            let mut offset = 0usize;
            let len = unsafe {
                t3_process_env_value(
                    pid as c_int,
                    THREAD_ID_ASSIGNMENT.as_ptr(),
                    self.buffer.as_mut_ptr().cast(),
                    self.buffer.len(),
                    &mut offset,
                )
            };
            let len = usize::try_from(len).ok()?;
            thread_id_from_bytes(self.buffer.get(offset..offset.checked_add(len)?)?)
        }

        pub fn argv0(&mut self, pid: u32) -> Option<Vec<u8>> {
            if self.buffer.is_empty() {
                self.buffer = vec![0; unsafe { t3_args_max() }];
            }
            let mut offset = 0usize;
            let len = unsafe {
                t3_process_argv0(
                    pid as c_int,
                    self.buffer.as_mut_ptr().cast(),
                    self.buffer.len(),
                    &mut offset,
                )
            };
            let len = usize::try_from(len).ok().filter(|len| *len > 0)?;
            Some(self.buffer.get(offset..offset.checked_add(len)?)?.to_vec())
        }
    }

    pub fn usage(row: &Row) -> Option<Usage> {
        let mut usage = ProcessUsage::default();
        if unsafe { t3_process_usage(row.pid as c_int, &mut usage) } != 0 {
            return None;
        }
        Some(Usage {
            cpu_time_ms: usage.cpu_time_ns / 1_000_000,
            child_cpu_time_ms: usage.child_cpu_time_ns / 1_000_000,
            footprint_bytes: usage.footprint_bytes,
        })
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{Identity, Row, THREAD_ID_ASSIGNMENT, Usage, short_name, thread_id_from_bytes};
    use crate::split_proc_stat;
    use std::ffi::{c_int, c_long};
    use std::fmt::Write;
    use std::fs::File;
    use std::io::Read;

    const SC_CLK_TCK: c_int = 2;

    unsafe extern "C" {
        fn sysconf(name: c_int) -> c_long;
    }

    pub struct Clock {
        boot_time_ms: u64,
        ticks_per_second: u64,
    }

    impl Clock {
        pub fn read() -> Self {
            let boot_time_seconds = std::fs::read_to_string("/proc/stat")
                .ok()
                .and_then(|stat| {
                    stat.lines()
                        .find_map(|line| line.strip_prefix("btime "))
                        .and_then(|value| value.trim().parse::<u64>().ok())
                })
                .unwrap_or(0);
            let ticks_per_second = u64::try_from(unsafe { sysconf(SC_CLK_TCK) })
                .ok()
                .filter(|ticks| *ticks > 0)
                .unwrap_or(100);
            Self {
                boot_time_ms: boot_time_seconds.saturating_mul(1_000),
                ticks_per_second,
            }
        }

        fn ticks_to_ms(&self, ticks: u64) -> u64 {
            ticks.saturating_mul(1_000) / self.ticks_per_second
        }
    }

    /// `/proc/<pid>/stat` fields from `state` (field 3) on, by their offset from it.
    const PPID: usize = 1;
    const UTIME: usize = 11;
    const STIME: usize = 12;
    const CUTIME: usize = 13;
    const CSTIME: usize = 14;
    const STARTTIME: usize = 19;

    fn parse_stat(stat: &[u8], clock: &Clock) -> Option<(u32, Identity, u64, (u64, u64))> {
        let (name, fields) = split_proc_stat(stat)?;
        let mut values = [0u64; STARTTIME + 1];
        let mut count = 0;
        for (index, field) in fields.take(values.len()).enumerate() {
            // tpgid is -1 without a terminal; the fields read here are never negative.
            values[index] = std::str::from_utf8(field)
                .ok()
                .and_then(|field| field.parse::<i64>().ok())
                .map_or(0, |value| value.max(0) as u64);
            count = index + 1;
        }
        if count < values.len() {
            return None;
        }
        let cpu_times_ms = (
            clock.ticks_to_ms(values[UTIME].saturating_add(values[STIME])),
            clock.ticks_to_ms(values[CUTIME].saturating_add(values[CSTIME])),
        );
        Some((
            u32::try_from(values[PPID]).ok()?,
            (values[STARTTIME], short_name(name)),
            clock
                .boot_time_ms
                .saturating_add(clock.ticks_to_ms(values[STARTTIME])),
            cpu_times_ms,
        ))
    }

    pub fn list(clock: &Clock) -> Vec<Row> {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        let mut path = String::with_capacity(32);
        // A stat line is under 1 KB: one read gets all of it, with no second read for EOF.
        let mut buffer = [0u8; 4_096];
        entries
            .filter_map(|entry| {
                let entry = entry.ok()?;
                let pid = entry.file_name().to_str()?.parse::<u32>().ok()?;
                path.clear();
                write!(path, "/proc/{pid}/stat").ok()?;
                let len = File::open(&path).ok()?.read(&mut buffer).ok()?;
                if len == buffer.len() {
                    return None;
                }
                let (ppid, identity, start_time_ms, cpu_times_ms) =
                    parse_stat(&buffer[..len], clock)?;
                Some(Row {
                    pid,
                    ppid,
                    identity,
                    start_time_ms,
                    cpu_times_ms,
                })
            })
            .collect()
    }

    #[derive(Default)]
    pub struct EnvironmentReader {
        buffer: Vec<u8>,
    }

    impl EnvironmentReader {
        /// Other users' processes fail with EACCES and read as none.
        pub fn thread_id(&mut self, pid: u32) -> Option<String> {
            self.buffer.clear();
            File::open(format!("/proc/{pid}/environ"))
                .ok()?
                .read_to_end(&mut self.buffer)
                .ok()?;
            let assignment = THREAD_ID_ASSIGNMENT.to_bytes();
            self.buffer
                .split(|&byte| byte == 0)
                .find_map(|entry| entry.strip_prefix(assignment))
                .and_then(thread_id_from_bytes)
        }

        pub fn argv0(&mut self, pid: u32) -> Option<Vec<u8>> {
            self.buffer.clear();
            File::open(format!("/proc/{pid}/cmdline"))
                .ok()?
                .read_to_end(&mut self.buffer)
                .ok()?;
            let first = self.buffer.split(|&byte| byte == 0).next()?;
            (!first.is_empty()).then(|| first.to_vec())
        }
    }

    /// Resident plus swapped pages, the closest Linux match to the macOS footprint.
    pub fn usage(row: &Row) -> Option<Usage> {
        let (cpu_time_ms, child_cpu_time_ms) = row.cpu_times_ms;
        let status = std::fs::read_to_string(format!("/proc/{}/status", row.pid)).ok()?;
        let kilobytes = |key: &str| {
            status
                .lines()
                .find_map(|line| line.strip_prefix(key))
                .and_then(|value| value.split_whitespace().next()?.parse::<u64>().ok())
                .unwrap_or(0)
        };
        Some(Usage {
            cpu_time_ms,
            child_cpu_time_ms,
            footprint_bytes: kilobytes("VmRSS:")
                .saturating_add(kilobytes("VmSwap:"))
                .saturating_mul(1_024),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_a_version_named_binary_by_its_command() {
        assert!(super::is_version_name(b"2.1.327"));
        assert!(!super::is_version_name(b"node"));
        assert!(!super::is_version_name(b"python3.14"));
        assert!(!super::is_version_name(b"2024"));
        assert_eq!(
            super::command_file_name(b"/Users/me/.local/bin/claude").as_deref(),
            Some("claude")
        );
        assert_eq!(
            super::command_file_name(b"claude").as_deref(),
            Some("claude")
        );
        assert_eq!(super::command_file_name(b"/usr/bin/"), None);
    }

    #[test]
    fn decodes_the_command_and_encodes_the_event() {
        let command = serde_json::from_str::<crate::Command>(
            r#"{"version":3,"type":"threadUsage","requestId":"usage-1"}"#,
        )
        .expect("thread usage command");
        assert!(matches!(
            command,
            crate::Command::ThreadUsage { version: 3, ref request_id } if request_id == "usage-1"
        ));

        let event = ThreadUsageEvent {
            version: PROTOCOL_VERSION,
            event_type: "threadUsage",
            request_id: "usage-1",
            sampled_at_unix_ms: 1_700_000_000_000,
            collection_duration_micros: 1_234,
            scanned_process_count: 1_600,
            processes: vec![
                ThreadUsageProcess {
                    pid: 10,
                    ppid: 1,
                    start_time_ms: 1_699_999_000_000,
                    name: "claude".to_owned(),
                    thread_id: Some("thread-1".to_owned()),
                    cpu_time_ms: 5_000,
                    child_cpu_time_ms: 300,
                    footprint_bytes: 1 << 30,
                },
                ThreadUsageProcess {
                    pid: 11,
                    ppid: 10,
                    start_time_ms: 1_699_999_500_000,
                    name: "llama-server".to_owned(),
                    thread_id: None,
                    cpu_time_ms: 0,
                    child_cpu_time_ms: 0,
                    footprint_bytes: 4_096,
                },
            ],
        };
        assert_eq!(
            serde_json::to_string(&event).unwrap(),
            concat!(
                r#"{"version":3,"type":"threadUsage","requestId":"usage-1","sampledAtUnixMs":1700000000000,"#,
                r#""collectionDurationMicros":1234,"scannedProcessCount":1600,"processes":["#,
                r#"{"pid":10,"ppid":1,"startTimeMs":1699999000000,"name":"claude","threadId":"thread-1","#,
                r#""cpuTimeMs":5000,"childCpuTimeMs":300,"footprintBytes":1073741824},"#,
                r#"{"pid":11,"ppid":10,"startTimeMs":1699999500000,"name":"llama-server","threadId":null,"#,
                r#""cpuTimeMs":0,"childCpuTimeMs":0,"footprintBytes":4096}]}"#,
            )
        );
    }

    #[test]
    fn reads_empty_and_oversized_thread_ids_as_none() {
        assert_eq!(thread_id_from_bytes(b""), None);
        assert_eq!(thread_id_from_bytes(b"t-1").as_deref(), Some("t-1"));
        assert_eq!(thread_id_from_bytes(&[b'x'; MAX_THREAD_ID_BYTES + 1]), None);
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod process_tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
    use std::time::Duration;

    /// macOS hides the environment of Apple's own binaries (/bin/sh, /bin/sleep), so
    /// the processes under test are this test binary, re-run as `helper_process`.
    const HELPER_SCRIPT: &str = "T3_THREAD_USAGE_TEST_HELPER";
    const HELPER_TEST: &str = "thread_usage::process_tests::helper_process";

    #[test]
    #[ignore = "a child process of the other tests here"]
    fn helper_process() {
        let Some(script) = std::env::var_os(HELPER_SCRIPT) else {
            return;
        };
        if script.is_empty() {
            std::thread::sleep(Duration::from_secs(30));
        } else {
            let _ = Command::new("/bin/sh").arg("-c").arg(script).status();
        }
    }

    fn helper_command() -> String {
        let exe = std::env::current_exe().unwrap();
        format!("'{}' {HELPER_TEST} --exact --ignored -q", exe.display())
    }

    struct Helper {
        child: Child,
        stdin: Option<ChildStdin>,
        stdout: BufReader<ChildStdout>,
    }

    impl Helper {
        /// Starts the helper tagged with `thread_id`, running `script` in a shell child.
        fn spawn(thread_id: &str, script: &str) -> Self {
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args([HELPER_TEST, "--exact", "--ignored", "-q"])
                .env("T3CODE_THREAD_ID", thread_id)
                .env(HELPER_SCRIPT, script)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn helper");
            Self {
                stdin: child.stdin.take(),
                stdout: BufReader::new(child.stdout.take().expect("helper stdout")),
                child,
            }
        }

        /// The next line the script wrote with a `T3:` prefix; libtest writes the rest.
        fn read_marked(&mut self) -> String {
            loop {
                let mut line = String::new();
                assert_ne!(self.stdout.read_line(&mut line).unwrap(), 0, "helper ended");
                if let Some(value) = line.trim().strip_prefix("T3:") {
                    return value.to_owned();
                }
            }
        }

        fn read_line(&mut self) -> String {
            let mut line = String::new();
            self.stdout.read_line(&mut line).unwrap();
            line.trim().to_owned()
        }

        fn finish(mut self) {
            drop(self.stdin.take());
            let _ = self.child.wait();
        }
    }

    /// Kills a pid the test's own children reported.
    fn kill(pid: u32) {
        let _ = Command::new("kill").arg(pid.to_string()).status();
    }

    fn is_helper(process: &ThreadUsageProcess) -> bool {
        process.name.starts_with("t3_resource")
    }

    /// Samples until `ready` holds: a fresh child may still be a copy of its parent, before its exec.
    fn sample_until(
        collector: &mut ThreadUsageCollector,
        ready: impl Fn(&[ThreadUsageProcess]) -> bool,
    ) -> Vec<ThreadUsageProcess> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let processes = collector.sample("test").processes;
            if ready(&processes) || Instant::now() > deadline {
                return processes;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn reports_tagged_processes_and_their_untagged_descendants() {
        let mut helper = Helper::spawn(
            "test-thread",
            &format!(
                "env -u T3CODE_THREAD_ID {HELPER_SCRIPT}= {} & echo T3:$!; wait",
                helper_command()
            ),
        );
        let grandchild_pid = helper.read_marked().parse::<u32>().unwrap();
        let mut collector = ThreadUsageCollector::default();
        let processes = sample_until(&mut collector, |processes| {
            processes
                .iter()
                .any(|process| process.pid == grandchild_pid && is_helper(process))
        });
        kill(grandchild_pid);
        let helper_pid = helper.child.id();
        helper.finish();

        let tagged = processes
            .iter()
            .find(|process| process.pid == helper_pid)
            .expect("tagged process");
        assert_eq!(tagged.thread_id.as_deref(), Some("test-thread"));
        assert_eq!(tagged.ppid, std::process::id());
        assert!(tagged.footprint_bytes > 0);
        let grandchild = processes
            .iter()
            .find(|process| process.pid == grandchild_pid)
            .expect("untagged descendant");
        assert!(is_helper(grandchild), "{grandchild:?}");
        assert_eq!(grandchild.thread_id, None);
        let shell = processes
            .iter()
            .find(|process| process.pid == grandchild.ppid)
            .expect("shell between them");
        assert_eq!(shell.ppid, helper_pid);
    }

    #[test]
    fn keeps_tagged_processes_after_their_parent_exits() {
        let mut helper = Helper::spawn(
            "test-detached",
            &format!(
                "{HELPER_SCRIPT}= {} >/dev/null 2>&1 & echo T3:$!",
                helper_command()
            ),
        );
        let orphan_pid = helper.read_marked().parse::<u32>().unwrap();
        let helper_pid = helper.child.id();
        helper.finish();
        let mut collector = ThreadUsageCollector::default();
        let processes = sample_until(&mut collector, |processes| {
            processes
                .iter()
                .any(|process| process.pid == orphan_pid && is_helper(process))
        });
        kill(orphan_pid);

        let orphan = processes
            .iter()
            .find(|process| process.pid == orphan_pid)
            .expect("detached process");
        assert_eq!(orphan.thread_id.as_deref(), Some("test-detached"));
        assert_ne!(orphan.ppid, helper_pid);
        assert_ne!(orphan.ppid, std::process::id());
    }

    /// `times` prints the shell's own user and system time, then its reaped children's.
    fn parse_times_line(line: &str) -> u64 {
        line.split_whitespace()
            .map(|value| {
                let (minutes, seconds) = value.trim_end_matches('s').split_once('m').unwrap();
                minutes.parse::<f64>().unwrap() * 60_000.0
                    + seconds.parse::<f64>().unwrap() * 1_000.0
            })
            .sum::<f64>() as u64
    }

    fn assert_close(actual: u64, expected: u64) {
        let tolerance = expected / 5 + 10;
        assert!(
            actual.abs_diff(expected) <= tolerance,
            "{actual} ms is not within 20% of {expected} ms"
        );
    }

    // An exec clears reaped-children times on macOS, so the shell stays a shell.
    #[test]
    fn reports_cpu_time_of_the_process_and_its_reaped_children() {
        const BURN: &str = "i=0; while [ $i -lt 100000 ]; do i=$((i+1)); done";
        let mut helper = Helper::spawn(
            "test-cpu",
            &format!("echo T3:$$; ({BURN}); {BURN}; echo T3:times; times; read _"),
        );
        let shell_pid = helper.read_marked().parse::<u32>().unwrap();
        assert_eq!(helper.read_marked(), "times");
        let own_ms = parse_times_line(&helper.read_line());
        let children_ms = parse_times_line(&helper.read_line());
        let processes = ThreadUsageCollector::default().sample("test").processes;
        helper.finish();

        let shell = processes
            .iter()
            .find(|process| process.pid == shell_pid)
            .expect("burning shell");
        assert!(children_ms >= 50, "the child burned only {children_ms} ms");
        assert_close(shell.child_cpu_time_ms, children_ms);
        assert_close(shell.cpu_time_ms, own_ms);
        assert!(shell.footprint_bytes > 0);
        assert!(shell.start_time_ms > 0);
    }
}
