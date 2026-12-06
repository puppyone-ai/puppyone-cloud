fn main() {
    println!("cargo:rerun-if-changed=src/c/x264_shim.c");
    println!("cargo:rerun-if-changed=src/c/x11_shim.c");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "linux" {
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
    }
}
