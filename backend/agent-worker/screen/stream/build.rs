fn main() {
    println!("cargo:rerun-if-changed=src/c/x264_shim.c");
    println!("cargo:rerun-if-changed=src/c/x11_shim.c");
    println!("cargo:rerun-if-changed=src/c/x11_monitor.h");
    println!("cargo:rerun-if-changed=src/c/win32_shim.c");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "macos" {
        println!("cargo:rerun-if-changed=src/c/mac.m");
        let mut native = cc::Build::new();
        native
            .file("src/c/mac.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .flag("-O2")
            .compile("po_mac_screen");
        // Clang lowers @available to a compiler-rt call on macOS 12.
        // rustc links with -nodefaultlibs, so supply the selected SDK toolchain's
        // runtime at final link time without bundling it into every rlib.
        let runtime = native
            .get_compiler()
            .to_command()
            .arg("--print-file-name=libclang_rt.osx.a")
            .output()
            .expect("query Clang's macOS runtime");
        let path = std::path::Path::new(std::str::from_utf8(&runtime.stdout).unwrap().trim());
        assert!(
            runtime.status.success() && path.is_absolute() && path.is_file(),
            "Clang could not locate libclang_rt.osx.a"
        );
        println!(
            "cargo:rustc-link-search=native={}",
            path.parent().unwrap().display()
        );
        println!("cargo:rustc-link-lib=static:-bundle=clang_rt.osx");
        for framework in [
            "ScreenCaptureKit",
            "ApplicationServices",
            "Foundation",
            "CoreVideo",
            "CoreMedia",
            "VideoToolbox",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    } else if target_os == "linux" {
        cc::Build::new()
            .file("src/c/x264_shim.c")
            .file("src/c/x11_shim.c")
            .flag_if_supported("-O2")
            .flag_if_supported("-Wall")
            .compile("puppyone_stream_native");

        println!("cargo:rustc-link-lib=x264");
        println!("cargo:rustc-link-lib=X11");
        println!("cargo:rustc-link-lib=Xext");
        println!("cargo:rustc-link-lib=Xtst");
        println!("cargo:rustc-link-lib=Xdamage");
        println!("cargo:rustc-link-lib=Xrandr");
    } else if target_os == "windows" {
        cc::Build::new()
            .file("src/c/win32_shim.c")
            .flag_if_supported("/O2")
            .flag_if_supported("-O2")
            .compile("puppyone_stream_native");

        println!("cargo:rustc-link-lib=user32");
        println!("cargo:rustc-link-lib=gdi32");
        println!("cargo:rustc-link-lib=d3d11");
        println!("cargo:rustc-link-lib=dxgi");
    }
}
