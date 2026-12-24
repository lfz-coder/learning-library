use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::portable::{
    current_platform, detect_dev_repo_root, locate_sidecar_runtime, resolve_storage_mode,
    user_home_dir, SidecarRuntime,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartMode {
    Normal,
    ReadOnly,
    ForceLock,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockConflictInfo {
    pub host: String,
    pub os: String,
    pub pid: Option<u64>,
    pub started_at: String,
    pub heartbeat_at: String,
    pub lock_path: String,
    pub data_dir: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendConnectionInfo {
    pub ready: bool,
    pub base_url: String,
    pub token: String,
    pub port: u16,
    pub storage_mode: String,
    pub data_dir: String,
    pub read_only: bool,
    pub runtime_kind: String,
    pub lock_conflict: Option<LockConflictInfo>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ReadyFilePayload {
    port: u16,
    #[serde(rename = "storageMode")]
    storage_mode: Option<String>,
}

#[cfg(windows)]
struct WindowsJobGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for WindowsJobGuard {}

#[cfg(windows)]
impl WindowsJobGuard {
    fn create_and_assign(child: &Child) -> Option<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(job);
                return None;
            }
            let proc_handle = child.as_raw_handle();
            if AssignProcessToJobObject(job, proc_handle) == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Self { handle: job })
        }
    }

    fn terminate_and_close(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe {
            if !self.handle.is_null() {
                TerminateJobObject(self.handle, 1);
                CloseHandle(self.handle);
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsJobGuard {
    fn drop(&mut self) {
        self.terminate_and_close();
    }
}

struct RunningSidecar {
    child: Child,
    port: u16,
    token: String,
    ready_file: PathBuf,
    #[cfg(unix)]
    pgid: i32,
    #[cfg(windows)]
    job: Option<WindowsJobGuard>,
}

struct SidecarInner {
    running: Option<RunningSidecar>,
    info: BackendConnectionInfo,
    resource_dir: Option<PathBuf>,
}

#[derive(Clone)]
pub struct SidecarManager {
    inner: Arc<Mutex<SidecarInner>>,
}

pub fn generate_internal_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

fn parse_http_status_and_body(raw: &[u8]) -> Result<(u16, String), String> {
    let text = String::from_utf8_lossy(raw);
    let (head, body) = text
        .split_once("\r\n\r\n")
        .or_else(|| text.split_once("\n\n"))
        .ok_or_else(|| "invalid HTTP response".to_string())?;
    let status_line = head.lines().next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("unparseable HTTP status: {status_line}"))?;
    Ok((status_code, body.to_string()))
}

fn loopback_http_request(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> Result<(u16, String), String> {
    let addr = format!("127.0.0.1:{port}");
    let mut stream = TcpStream::connect_timeout(
        &addr.parse().map_err(|e| format!("bad addr: {e}"))?,
        timeout,
    )
    .map_err(|e| format!("connect failed: {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let payload = body.unwrap_or("");
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n"
    );
    if let Some(tok) = token {
        if !tok.is_empty() {
            req.push_str(&format!("X-Learning-Token: {tok}\r\n"));
        }
    }
    if !payload.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");
    req.push_str(payload);

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write failed: {e}"))?;
    let _ = stream.flush();

    let mut resp = Vec::new();
    stream
        .read_to_end(&mut resp)
        .map_err(|e| format!("read failed: {e}"))?;
    parse_http_status_and_body(&resp)
}

fn parse_lock_conflict_from_stderr(lines: &[String], data_dir: &Path) -> LockConflictInfo {
    for line in lines {
        if let Some(raw_json) = line.strip_prefix("LOCK_CONFLICT_JSON:") {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(raw_json.trim()) {
                return LockConflictInfo {
                    host: v.get("host").and_then(|x| x.as_str()).unwrap_or("未知主机").to_string(),
                    os: v.get("os").and_then(|x| x.as_str()).unwrap_or("未知系统").to_string(),
                    pid: v.get("pid").and_then(|x| x.as_u64()),
                    started_at: v.get("startedAt").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    heartbeat_at: v.get("heartbeatAt").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    lock_path: v
                        .get("lockPath")
                        .and_then(|x| x.as_str())
                        .map(str::to_string)
                        .unwrap_or_else(|| data_dir.join(".lock").to_string_lossy().to_string()),
                    data_dir: v
                        .get("dataDir")
                        .and_then(|x| x.as_str())
                        .map(str::to_string)
                        .unwrap_or_else(|| data_dir.to_string_lossy().to_string()),
                    message: v
                        .get("message")
                        .and_then(|x| x.as_str())
                        .unwrap_or("资料目录正被另一个实例使用")
                        .to_string(),
                };
            }
        }
    }

    // Fallback: read data/.lock directly if present
    let lock_path = data_dir.join(".lock");
    if let Ok(text) = std::fs::read_to_string(&lock_path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            let host = v.get("host").and_then(|x| x.as_str()).unwrap_or("未知主机").to_string();
            let os = v.get("os").and_then(|x| x.as_str()).unwrap_or("未知系统").to_string();
            let pid = v.get("pid").and_then(|x| x.as_u64());
            return LockConflictInfo {
                host: host.clone(),
                os: os.clone(),
                pid,
                started_at: v.get("startedAt").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                heartbeat_at: v.get("heartbeatAt").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                lock_path: lock_path.to_string_lossy().to_string(),
                data_dir: data_dir.to_string_lossy().to_string(),
                message: format!(
                    "资料目录正被另一个实例使用（主机：{host}，系统：{os}，PID：{}）。",
                    pid.map(|p| p.to_string()).unwrap_or_else(|| "?".to_string())
                ),
            };
        }
    }

    LockConflictInfo {
        host: "未知主机".to_string(),
        os: "未知系统".to_string(),
        pid: None,
        started_at: String::new(),
        heartbeat_at: String::new(),
        lock_path: lock_path.to_string_lossy().to_string(),
        data_dir: data_dir.to_string_lossy().to_string(),
        message: "资料目录正被另一个实例使用，请先关闭另一台设备或实例后再打开。".to_string(),
    }
}

fn stop_running_sidecar(mut proc_handle: RunningSidecar) {
    if proc_handle.port > 0 {
        let _ = loopback_http_request(
            proc_handle.port,
            "POST",
            "/api/system/prepare-shutdown",
            Some(&proc_handle.token),
            Some(r#"{"mode":"shutdown"}"#),
            Duration::from_secs(10),
        );
    }

    // Request graceful termination of the entire process group / child
    #[cfg(unix)]
    unsafe {
        if proc_handle.pgid > 0 {
            libc::killpg(proc_handle.pgid, libc::SIGTERM);
        }
    }

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match proc_handle.child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break,
        }
    }

    // Force-kill entire process tree if anything remains alive
    #[cfg(unix)]
    unsafe {
        if proc_handle.pgid > 0 {
            libc::killpg(proc_handle.pgid, libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    {
        if let Some(ref mut job) = proc_handle.job {
            job.terminate_and_close();
        }
    }
    let _ = proc_handle.child.kill();
    let _ = proc_handle.child.wait();
    let _ = std::fs::remove_file(&proc_handle.ready_file);
}

impl SidecarManager {
    pub fn new(resource_dir: Option<PathBuf>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(SidecarInner {
                running: None,
                info: BackendConnectionInfo {
                    ready: false,
                    base_url: String::new(),
                    token: String::new(),
                    port: 0,
                    storage_mode: "unknown".to_string(),
                    data_dir: String::new(),
                    read_only: false,
                    runtime_kind: "unknown".to_string(),
                    lock_conflict: None,
                    error: None,
                },
                resource_dir,
            })),
        }
    }

    pub fn current_info(&self) -> BackendConnectionInfo {
        self.inner.lock().unwrap().info.clone()
    }

    pub fn start(&self, mode: StartMode) -> BackendConnectionInfo {
        // Stop any existing instance first so we never leak processes.
        self.prepare_and_stop();

        let resource_dir = self.inner.lock().unwrap().resource_dir.clone();
        let exe_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
        let env_map: HashMap<String, String> = std::env::vars().collect();
        let home_dir = user_home_dir();
        let platform = current_platform();
        let is_macos = platform == "macos";
        let storage = resolve_storage_mode(&exe_path, platform, home_dir.as_deref(), &env_map);
        let repo_root = detect_dev_repo_root();
        let env_runtime = env_map.get("LEARNING_RUNTIME_DIR").map(String::as_str);

        let runtime = match locate_sidecar_runtime(
            &exe_path,
            resource_dir.as_deref(),
            repo_root.as_deref(),
            env_runtime,
            is_macos,
            home_dir.as_deref(),
        ) {
            Some(rt) => rt,
            None => {
                let info = BackendConnectionInfo {
                    ready: false,
                    base_url: String::new(),
                    token: String::new(),
                    port: 0,
                    storage_mode: storage.mode,
                    data_dir: storage.data_dir.to_string_lossy().to_string(),
                    read_only: mode == StartMode::ReadOnly,
                    runtime_kind: "missing".to_string(),
                    lock_conflict: None,
                    error: Some("未找到内置 Python Sidecar 运行时或开发环境 Python 入口".to_string()),
                };
                self.inner.lock().unwrap().info = info.clone();
                return info;
            }
        };

        let runtime_kind = runtime.kind().to_string();
        let token = generate_internal_token();
        let ready_file = std::env::temp_dir().join(format!(
            "learning-library-ready-{}-{}.json",
            std::process::id(),
            &token[..12]
        ));
        let _ = std::fs::remove_file(&ready_file);

        let mut cmd = match &runtime {
            SidecarRuntime::Bundled {
                runtime_dir,
                python_bin,
                entrypoint,
            } => {
                let mut c = Command::new(python_bin);
                c.arg(entrypoint);
                c.current_dir(runtime_dir);
                c.env("LEARNING_RUNTIME_DIR", runtime_dir);
                c.env("LEARNING_PACKAGED", "1");
                c.env("PYTHONNOUSERSITE", "1");
                c
            }
            SidecarRuntime::DevPython {
                python_bin,
                repo_root,
            } => {
                let mut c = Command::new(python_bin);
                c.arg("-m").arg("server.import_server");
                c.current_dir(repo_root);
                c
            }
        };

        cmd.env("LEARNING_PORT", "0")
            .env("LEARNING_INTERNAL_TOKEN", &token)
            .env("LEARNING_READY_FILE", &ready_file)
            .env("PYTHONUNBUFFERED", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        if let Some(app_dir) = &storage.app_dir {
            cmd.env("LEARNING_APP_DIR", app_dir);
        }
        if storage.mode == "portable" || storage.mode == "explicit" {
            cmd.env("LEARNING_HOME", &storage.data_dir);
        }
        match mode {
            StartMode::ReadOnly => {
                cmd.env("LEARNING_READ_ONLY", "1");
            }
            StartMode::ForceLock => {
                cmd.env("LEARNING_FORCE_LOCK", "1");
            }
            StartMode::Normal => {}
        }

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                cmd.pre_exec(|| {
                    libc::setpgid(0, 0);
                    Ok(())
                });
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let info = BackendConnectionInfo {
                    ready: false,
                    base_url: String::new(),
                    token: String::new(),
                    port: 0,
                    storage_mode: storage.mode,
                    data_dir: storage.data_dir.to_string_lossy().to_string(),
                    read_only: mode == StartMode::ReadOnly,
                    runtime_kind,
                    lock_conflict: None,
                    error: Some(format!("启动本地后端服务失败：{err}")),
                };
                self.inner.lock().unwrap().info = info.clone();
                return info;
            }
        };

        #[cfg(unix)]
        let pgid = child.id() as i32;
        #[cfg(windows)]
        let job = WindowsJobGuard::create_and_assign(&child);

        let stderr_lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        if let Some(stderr) = child.stderr.take() {
            let buf_ref = Arc::clone(&stderr_lines);
            std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let mut guard = buf_ref.lock().unwrap();
                    if guard.len() > 200 {
                        guard.remove(0);
                    }
                    guard.push(line);
                }
            });
        }

        let start_deadline = Instant::now() + Duration::from_secs(25);
        let mut ready_payload: Option<ReadyFilePayload> = None;

        while Instant::now() < start_deadline {
            if ready_file.is_file() {
                if let Ok(raw) = std::fs::read_to_string(&ready_file) {
                    if let Ok(parsed) = serde_json::from_str::<ReadyFilePayload>(&raw) {
                        if parsed.port > 0 {
                            ready_payload = Some(parsed);
                            break;
                        }
                    }
                }
            }

            if let Ok(Some(status)) = child.try_wait() {
                std::thread::sleep(Duration::from_millis(80));
                let _ = std::fs::remove_file(&ready_file);
                let captured = stderr_lines.lock().unwrap().clone();
                if status.code() == Some(2) {
                    let conflict = parse_lock_conflict_from_stderr(&captured, &storage.data_dir);
                    let info = BackendConnectionInfo {
                        ready: false,
                        base_url: String::new(),
                        token: String::new(),
                        port: 0,
                        storage_mode: storage.mode,
                        data_dir: storage.data_dir.to_string_lossy().to_string(),
                        read_only: false,
                        runtime_kind,
                        lock_conflict: Some(conflict),
                        error: None,
                    };
                    self.inner.lock().unwrap().info = info.clone();
                    return info;
                }
                let detail = captured
                    .iter()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .cloned()
                    .unwrap_or_else(|| format!("进程提前退出（exit={status}）"));
                let info = BackendConnectionInfo {
                    ready: false,
                    base_url: String::new(),
                    token: String::new(),
                    port: 0,
                    storage_mode: storage.mode,
                    data_dir: storage.data_dir.to_string_lossy().to_string(),
                    read_only: mode == StartMode::ReadOnly,
                    runtime_kind,
                    lock_conflict: None,
                    error: Some(format!("本地后端启动失败：{detail}")),
                };
                self.inner.lock().unwrap().info = info.clone();
                return info;
            }

            std::thread::sleep(Duration::from_millis(60));
        }

        let Some(ready) = ready_payload else {
            let stale = RunningSidecar {
                child,
                port: 0,
                token,
                ready_file,
                #[cfg(unix)]
                pgid,
                #[cfg(windows)]
                job,
            };
            stop_running_sidecar(stale);
            let info = BackendConnectionInfo {
                ready: false,
                base_url: String::new(),
                token: String::new(),
                port: 0,
                storage_mode: storage.mode,
                data_dir: storage.data_dir.to_string_lossy().to_string(),
                read_only: mode == StartMode::ReadOnly,
                runtime_kind,
                lock_conflict: None,
                error: Some("等待本地后端启动超时（25s）".to_string()),
            };
            self.inner.lock().unwrap().info = info.clone();
            return info;
        };

        // Wait for /api/health to respond 200 OK
        let health_deadline = Instant::now() + Duration::from_secs(10);
        let mut health_ok = false;
        let mut resolved_mode = ready.storage_mode.unwrap_or(storage.mode.clone());
        while Instant::now() < health_deadline {
            if let Ok((200, body)) = loopback_http_request(
                ready.port,
                "GET",
                "/api/health",
                Some(&token),
                None,
                Duration::from_secs(2),
            ) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
                    if v.get("ok").and_then(|x| x.as_bool()) == Some(true) {
                        if let Some(m) = v.get("storageMode").and_then(|x| x.as_str()) {
                            resolved_mode = m.to_string();
                        }
                        health_ok = true;
                        break;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(60));
        }

        if !health_ok {
            let stale = RunningSidecar {
                child,
                port: ready.port,
                token,
                ready_file,
                #[cfg(unix)]
                pgid,
                #[cfg(windows)]
                job,
            };
            stop_running_sidecar(stale);
            let info = BackendConnectionInfo {
                ready: false,
                base_url: String::new(),
                token: String::new(),
                port: 0,
                storage_mode: resolved_mode,
                data_dir: storage.data_dir.to_string_lossy().to_string(),
                read_only: mode == StartMode::ReadOnly,
                runtime_kind,
                lock_conflict: None,
                error: Some("本地后端健康检查（/api/health）未就绪".to_string()),
            };
            self.inner.lock().unwrap().info = info.clone();
            return info;
        }

        let info = BackendConnectionInfo {
            ready: true,
            base_url: format!("http://127.0.0.1:{}", ready.port),
            token: token.clone(),
            port: ready.port,
            storage_mode: resolved_mode,
            data_dir: storage.data_dir.to_string_lossy().to_string(),
            read_only: mode == StartMode::ReadOnly,
            runtime_kind,
            lock_conflict: None,
            error: None,
        };

        let mut guard = self.inner.lock().unwrap();
        guard.running = Some(RunningSidecar {
            child,
            port: ready.port,
            token,
            ready_file,
            #[cfg(unix)]
            pgid,
            #[cfg(windows)]
            job,
        });
        guard.info = info.clone();
        info
    }

    pub fn prepare_and_stop(&self) {
        let taken = {
            let mut guard = self.inner.lock().unwrap();
            guard.running.take()
        };
        if let Some(proc_handle) = taken {
            stop_running_sidecar(proc_handle);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn internal_token_is_64_hex_chars_and_unique() {
        let a = generate_internal_token();
        let b = generate_internal_token();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn parse_lock_conflict_json_line() {
        let lines = vec![
            r#"LOCK_CONFLICT_JSON:{"host":"OtherMac","os":"Darwin","pid":4242,"startedAt":"2026-12-23T10:00:00Z","heartbeatAt":"2026-12-23T10:01:00Z","lockPath":"/usb/data/.lock","dataDir":"/usb/data","message":"busy"}"#.to_string(),
        ];
        let info = parse_lock_conflict_from_stderr(&lines, Path::new("/usb/data"));
        assert_eq!(info.host, "OtherMac");
        assert_eq!(info.os, "Darwin");
        assert_eq!(info.pid, Some(4242));
        assert_eq!(info.message, "busy");
    }

    #[test]
    fn parse_http_response_extracts_status_and_body() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true}";
        let (status, body) = parse_http_status_and_body(raw).unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, "{\"ok\":true}");
    }
}
