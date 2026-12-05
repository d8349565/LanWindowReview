use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=app.rc");
    println!("cargo:rerun-if-changed=app.manifest");
    println!("cargo:rerun-if-changed=../assets/app.ico");
    println!("cargo:rerun-if-changed=ui/index.html");
    println!("cargo:rerun-if-changed=../assets/logo-64.png");
    println!("cargo:rerun-if-changed=../assets/logo-32.png");
    println!("cargo:rerun-if-changed=../assets/logo-256.png");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "windows" {
        return;
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR missing"));
    let res_obj = out_dir.join("app_resource.o");

    let windres = env::var("WINDRES")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "x86_64-w64-mingw32-windres".to_string());

    let status = Command::new(&windres)
        .args(["-O", "coff", "-c", "65001", "app.rc"])
        .arg(&res_obj)
        .status()
        .or_else(|_| {
            Command::new("windres")
                .args(["-O", "coff", "-c", "65001", "app.rc"])
                .arg(&res_obj)
                .status()
        })
        .expect("Failed to execute windres to embed app.ico and manifest");

    assert!(status.success(), "windres failed with status: {status}");
    println!("cargo:rustc-link-arg={}", res_obj.display());
}
