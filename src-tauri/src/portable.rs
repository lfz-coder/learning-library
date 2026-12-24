use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const APP_BUNDLE_ID: &str = "com.lfzcoder.learninglibrary";
pub const APP_DIR_NAME_WIN: &str = "LearningLibrary";
pub const APP_DIR_NAME_LINUX: &str = "learning-library";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedStorage {
    /// "portable" | "standard" | "explicit"
    pub mode: String,
    pub app_dir: Option<PathBuf>,
    pub data_dir: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidecarRuntime {
    Bundled {
        runtime_dir: PathBuf,
        python_bin: PathBuf,
        entrypoint: PathBuf,
    },
    DevPython {
        python_bin: PathBuf,
        repo_root: PathBuf,
    },
}

impl SidecarRuntime {
    pub fn kind(&self) -> &'static str {
        match self {
            SidecarRuntime::Bundled { .. } => "bundled",
            SidecarRuntime::DevPython { .. } => "dev-python",
        }
    }
}

fn normalize_path(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Resolve the candidate portable base directory next to the executable (or `.app` parent on macOS).
/// On macOS, `/Applications` and `~/Applications` are explicitly excluded to prevent false positives.
pub fn detect_portable_base(
    exe_path: &Path,
    is_macos: bool,
    home_dir: Option<&Path>,
) -> Option<PathBuf> {
    let exe_dir = exe_path.parent()?;
    if is_macos {
        let mut ignored = vec![PathBuf::from("/Applications")];
        if let Ok(canon) = std::fs::canonicalize("/Applications") {
            ignored.push(canon);
        }
        if let Some(home) = home_dir {
            let user_apps = home.join("Applications");
            if let Ok(canon) = std::fs::canonicalize(&user_apps) {
                ignored.push(canon);
            }
            ignored.push(user_apps);
        }

        for ancestor in exe_path.ancestors() {
            if ancestor
                .extension()
                .and_then(|s| s.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("app"))
                .unwrap_or(false)
            {
                let parent = ancestor.parent()?;
                let norm_parent = normalize_path(parent);
                if ignored.iter().any(|ig| ig == parent || ig == &norm_parent) {
                    return None;
                }
                return Some(parent.to_path_buf());
            }
        }

        let norm_dir = normalize_path(exe_dir);
        if ignored.iter().any(|ig| ig == exe_dir || ig == &norm_dir) {
            return None;
        }
        return Some(exe_dir.to_path_buf());
    }

    Some(exe_dir.to_path_buf())
}

pub fn os_standard_data_dir(
    platform: &str,
    home_dir: Option<&Path>,
    env: &HashMap<String, String>,
) -> PathBuf {
    let home = home_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    match platform {
        "macos" => home
            .join("Library")
            .join("Application Support")
            .join(APP_BUNDLE_ID)
            .join("data"),
        "windows" => {
            let base = env
                .get("LOCALAPPDATA")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData").join("Local"));
            base.join(APP_DIR_NAME_WIN).join("data")
        }
        _ => {
            let base = env
                .get("XDG_DATA_HOME")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".local").join("share"));
            base.join(APP_DIR_NAME_LINUX).join("data")
        }
    }
}

pub fn resolve_storage_mode(
    exe_path: &Path,
    platform: &str,
    home_dir: Option<&Path>,
    env: &HashMap<String, String>,
) -> ResolvedStorage {
    if let Some(explicit) = env
        .get("LEARNING_HOME")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        return ResolvedStorage {
            mode: "explicit".to_string(),
            app_dir: exe_path.parent().map(Path::to_path_buf),
            data_dir: PathBuf::from(explicit),
        };
    }

    let is_macos = platform == "macos";
    if let Some(base) = detect_portable_base(exe_path, is_macos, home_dir) {
        if base.join("data").is_dir() || base.join("portable.flag").is_file() {
            return ResolvedStorage {
                mode: "portable".to_string(),
                app_dir: Some(base.clone()),
                data_dir: base.join("data"),
            };
        }
    }

    ResolvedStorage {
        mode: "standard".to_string(),
        app_dir: exe_path.parent().map(Path::to_path_buf),
        data_dir: os_standard_data_dir(platform, home_dir, env),
    }
}

fn check_bundled_runtime(runtime_dir: &Path) -> Option<SidecarRuntime> {
    let entrypoint = runtime_dir.join("start_server.py");
    if !entrypoint.is_file() {
        return None;
    }
    let candidates = [
        runtime_dir.join("python").join("bin").join("python3"),
        runtime_dir.join("python").join("bin").join("python"),
        runtime_dir.join("python").join("python.exe"),
    ];
    for python_bin in candidates {
        if python_bin.is_file() {
            return Some(SidecarRuntime::Bundled {
                runtime_dir: runtime_dir.to_path_buf(),
                python_bin,
                entrypoint,
            });
        }
    }
    None
}

/// Locate the Python Sidecar runtime, preferring bundled `runtime/` and falling back to system Python in dev mode.
pub fn locate_sidecar_runtime(
    exe_path: &Path,
    resource_dir: Option<&Path>,
    repo_root: Option<&Path>,
    env_runtime_dir: Option<&str>,
    is_macos: bool,
    home_dir: Option<&Path>,
) -> Option<SidecarRuntime> {
    if let Some(explicit) = env_runtime_dir.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = check_bundled_runtime(Path::new(explicit)) {
            return Some(found);
        }
    }

    if let Some(res) = resource_dir {
        if let Some(found) = check_bundled_runtime(&res.join("runtime")) {
            return Some(found);
        }
    }

    if let Some(exe_dir) = exe_path.parent() {
        if let Some(found) = check_bundled_runtime(&exe_dir.join("runtime")) {
            return Some(found);
        }
    }

    if let Some(base) = detect_portable_base(exe_path, is_macos, home_dir) {
        if let Some(found) = check_bundled_runtime(&base.join("runtime")) {
            return Some(found);
        }
    }

    if let Some(root) = repo_root {
        if let Some(found) = check_bundled_runtime(&root.join("dist-sidecar").join("runtime")) {
            return Some(found);
        }
        if root.join("server").join("import_server.py").is_file() {
            let py = if cfg!(windows) {
                PathBuf::from("python")
            } else {
                PathBuf::from("python3")
            };
            return Some(SidecarRuntime::DevPython {
                python_bin: py,
                repo_root: root.to_path_buf(),
            });
        }
    }

    None
}

pub fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub fn detect_dev_repo_root() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.clone());
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.to_path_buf());
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().take(6) {
            candidates.push(ancestor.to_path_buf());
        }
    }
    candidates
        .into_iter()
        .find(|dir| dir.join("server").join("import_server.py").is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn macos_applications_is_never_portable() {
        let home = PathBuf::from("/Users/tester");
        let exe = PathBuf::from("/Applications/阅格 Koma.app/Contents/MacOS/learning-library-desktop");
        assert_eq!(detect_portable_base(&exe, true, Some(&home)), None);

        let user_exe = PathBuf::from(
            "/Users/tester/Applications/阅格 Koma.app/Contents/MacOS/learning-library-desktop",
        );
        assert_eq!(detect_portable_base(&user_exe, true, Some(&home)), None);
    }

    #[test]
    fn macos_app_parent_with_portable_flag_is_portable() {
        let tmp = tempdir().unwrap();
        let usb = tmp.path().join("MyUSB");
        let exe = usb
            .join("阅格 Koma.app")
            .join("Contents")
            .join("MacOS")
            .join("learning-library-desktop");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(usb.join("portable.flag"), "").unwrap();

        let env = HashMap::new();
        let resolved = resolve_storage_mode(&exe, "macos", Some(tmp.path()), &env);
        assert_eq!(resolved.mode, "portable");
        assert_eq!(resolved.data_dir, usb.join("data"));
    }

    #[test]
    fn macos_app_parent_with_data_dir_is_portable() {
        let tmp = tempdir().unwrap();
        let usb = tmp.path().join("PortableMac");
        let exe = usb
            .join("阅格 Koma.app")
            .join("Contents")
            .join("MacOS")
            .join("learning-library-desktop");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::create_dir_all(usb.join("data")).unwrap();

        let env = HashMap::new();
        let resolved = resolve_storage_mode(&exe, "macos", Some(tmp.path()), &env);
        assert_eq!(resolved.mode, "portable");
        assert_eq!(resolved.data_dir, usb.join("data"));
    }

    #[test]
    fn win_linux_adjacent_data_or_flag_is_portable() {
        let tmp = tempdir().unwrap();
        let folder = tmp.path().join("KomaPortable");
        let exe = folder.join("learning-library-desktop.exe");
        fs::create_dir_all(&folder).unwrap();
        fs::write(&exe, "").unwrap();
        fs::write(folder.join("portable.flag"), "").unwrap();

        let env = HashMap::new();
        let resolved = resolve_storage_mode(&exe, "windows", Some(tmp.path()), &env);
        assert_eq!(resolved.mode, "portable");
        assert_eq!(resolved.data_dir, folder.join("data"));

        fs::remove_file(folder.join("portable.flag")).unwrap();
        let standard = resolve_storage_mode(&exe, "windows", Some(tmp.path()), &env);
        assert_eq!(standard.mode, "standard");
        assert!(standard.data_dir.ends_with("LearningLibrary/data")
            || standard.data_dir.ends_with("LearningLibrary\\data"));
    }

    #[test]
    fn explicit_learning_home_wins_over_portable() {
        let tmp = tempdir().unwrap();
        let usb = tmp.path().join("USB");
        let exe = usb.join("app");
        fs::create_dir_all(&usb).unwrap();
        fs::write(usb.join("portable.flag"), "").unwrap();

        let mut env = HashMap::new();
        let custom = tmp.path().join("custom-data");
        env.insert(
            "LEARNING_HOME".to_string(),
            custom.to_string_lossy().to_string(),
        );
        let resolved = resolve_storage_mode(&exe, "linux", Some(tmp.path()), &env);
        assert_eq!(resolved.mode, "explicit");
        assert_eq!(resolved.data_dir, custom);
    }

    #[test]
    fn locate_runtime_prefers_bundled_over_dev_python() {
        let tmp = tempdir().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(repo.join("server")).unwrap();
        fs::write(repo.join("server").join("import_server.py"), "").unwrap();

        let exe = tmp.path().join("bin").join("desktop");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();

        // Without runtime/, falls back to DevPython
        let dev = locate_sidecar_runtime(&exe, None, Some(&repo), None, false, None).unwrap();
        assert_eq!(dev.kind(), "dev-python");

        // With bundled runtime/ next to exe, picks Bundled
        let rt = exe.parent().unwrap().join("runtime");
        fs::create_dir_all(rt.join("python").join("bin")).unwrap();
        fs::write(rt.join("start_server.py"), "").unwrap();
        fs::write(rt.join("python").join("bin").join("python3"), "").unwrap();

        let bundled = locate_sidecar_runtime(&exe, None, Some(&repo), None, false, None).unwrap();
        assert_eq!(bundled.kind(), "bundled");
    }
}
