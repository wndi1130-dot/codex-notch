fn main() {
    // GNU windres cannot open files under a non-ASCII path such as "바탕 화면".
    // Copy the icon into OUT_DIR (the build folder, ASCII on this machine) and point the resource there.
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let ico = out.join("icon.ico");
    std::fs::copy("icons/icon.ico", &ico).expect("icons/icon.ico missing");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    let attrs = tauri_build::Attributes::new().windows_attributes(tauri_build::WindowsAttributes::new().window_icon_path(&ico));
    tauri_build::try_build(attrs).expect("tauri build step failed");
}
