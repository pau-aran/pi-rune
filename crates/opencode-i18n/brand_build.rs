//! Daisy Bloom: the build reads `locales/`, kept identical to upstream's, and writes a copy to
//! `OUT_DIR/locales` with the product renamed (`brand.rs`).

use std::path::{Path, PathBuf};
use std::{fs, io};

use crate::brand::rename_message;

/// Copies the catalogs in `src` to `out/locales` with the product renamed and returns the copy.
/// A file is written only when its text changes, so an unchanged catalog doesn't rebuild.
pub fn rename(src: &Path, out: &Path) -> io::Result<PathBuf> {
    println!("cargo:rerun-if-changed={}", src.display());
    let dst = out.join("locales");
    fs::create_dir_all(&dst)?;
    write_if_changed(&dst.join("locales.json"), &fs::read_to_string(src.join("locales.json"))?)?;
    for layer in fs::read_dir(src)? {
        let layer = layer?;
        if !layer.file_type()?.is_dir() {
            continue;
        }
        let into = dst.join(layer.file_name());
        fs::create_dir_all(&into)?;
        for file in fs::read_dir(layer.path())? {
            let file = file?;
            let mut messages: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&fs::read_to_string(file.path())?)?;
            for (key, value) in &mut messages {
                if let Some(text) = value.as_str() {
                    *value = rename_message(key, text).into();
                }
            }
            write_if_changed(&into.join(file.file_name()), &serde_json::to_string(&messages)?)?;
        }
    }
    Ok(dst)
}

fn write_if_changed(path: &Path, text: &str) -> io::Result<()> {
    if fs::read_to_string(path).is_ok_and(|old| old == text) {
        return Ok(());
    }
    fs::write(path, text)
}
