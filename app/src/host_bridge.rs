use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::win32::CREATE_NO_WINDOW;

pub struct HostBridge {
    root: PathBuf,
    node_exe: PathBuf,
    child: Arc<Mutex<Option<Child>>>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    on_message: Arc<dyn Fn(String) + Send + Sync>,
    on_exit: Arc<dyn Fn(String) + Send + Sync>,
}

impl HostBridge {
    pub fn new(
        root: PathBuf,
        node_exe: PathBuf,
        on_message: impl Fn(String) + Send + Sync + 'static,
        on_exit: impl Fn(String) + Send + Sync + 'static,
    ) -> Self {
        Self {
            root,
            node_exe,
            child: Arc::new(Mutex::new(None)),
            stdin: Arc::new(Mutex::new(None)),
            on_message: Arc::new(on_message),
            on_exit: Arc::new(on_exit),
        }
    }

    pub fn ensure_started(&self) -> Result<(), String> {
        let mut guard = self.child.lock().unwrap();
        if let Some(child) = guard.as_mut() {
            if matches!(child.try_wait(), Ok(None)) {
                return Ok(());
            }
        }
        let host_script = self.root.join("host.mjs");
        if !host_script.is_file() {
            return Err("未找到 host.mjs，请确认运行包完整。".to_string());
        }

        let mut proc = Command::new(&self.node_exe)
            .arg(&host_script)
            .current_dir(&self.root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("无法启动本机服务（Node.js）：{e}"))?;

        let child_stdin = proc.stdin.take();
        let child_stdout = proc.stdout.take();
        *self.stdin.lock().unwrap() = child_stdin;
        *guard = Some(proc);

        if let Some(stdout) = child_stdout {
            let on_msg = Arc::clone(&self.on_message);
            let on_exit = Arc::clone(&self.on_exit);
            thread::spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines() {
                    match line {
                        Ok(text) if !text.trim().is_empty() => on_msg(text),
                        Ok(_) => {}
                        Err(_) => break,
                    }
                }
                on_exit("本机服务已停止。点「重试启动」可重新连接。".to_string());
            });
        }

        Ok(())
    }

    pub fn send(&self, command: &Value) -> Result<(), String> {
        self.ensure_started()?;
        let mut line = serde_json::to_string(command).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut guard = self.stdin.lock().unwrap();
        let stdin = guard
            .as_mut()
            .ok_or_else(|| "本机服务输入管道未就绪。".to_string())?;
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("无法发送命令到本机服务：{e}"))
    }

    pub fn shutdown(&self) {
        let _ = self.send(&serde_json::json!({ "type": "shutdown" }));
        *self.stdin.lock().unwrap() = None;
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let deadline = Instant::now() + Duration::from_millis(3200);
            loop {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    break;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                thread::sleep(Duration::from_millis(40));
            }
        }
    }
}

pub fn resolve_node_exe(root: &Path) -> Option<PathBuf> {
    let bundled = root.join("bin").join("node.exe");
    if bundled.is_file() {
        return Some(bundled);
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("node.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}
