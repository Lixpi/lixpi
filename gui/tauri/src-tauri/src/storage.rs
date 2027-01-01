// Chromium's macOS provider contacts Keychain even if the app never asks
// to save passwords. Use its in-process provider only with memory-backed
// contexts. Its built-in constant cannot protect an on-disk cookie store.

use std::io;

use tauri_runtime_cef::{
    Cef,
    SecretStorage,
    cef::CefString,
};

const RUNTIME_DIRECTORY: &str = "cef-session";

pub(crate) fn configure(runtime: Cef) -> tauri::Result<Cef> {
    let cache = dirs::cache_dir().ok_or_else(|| io::Error::other("Could not find the macOS cache directory for Chromium"))?;

    Ok(runtime
        .root_cache_path(cache.join("com.lixpi.desktop").join(RUNTIME_DIRECTORY))
        .secret_storage(SecretStorage::Mock)
        .persist_session_cookies(false)
        .with_settings(|settings| {
            // Only runtime files and diagnostics need a directory. An empty
            // cache path makes the global context off the record as well.
            settings.root_cache_path = std::mem::replace(&mut settings.cache_path, CefString::from(""));
        }))
}
