fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/process_identities.c");
        println!("cargo:rerun-if-changed=src/thread_usage.c");
        cc::Build::new()
            .file("src/process_identities.c")
            .file("src/thread_usage.c")
            .compile("process_identities");
    }
}
