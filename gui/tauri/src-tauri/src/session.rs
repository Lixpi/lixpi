// Only the app's authentication cache survives quitting Chromium. Each
// configured web origin has its own file and authenticated encryption scope.
// The per-install key is a user-private file, never sent to the webview.

#[cfg(target_os = "macos")]
use std::sync::Mutex;
use std::{
    collections::BTreeMap,
    fs,
    io::{
        self,
        Write,
    },
    os::unix::fs::DirBuilderExt,
    path::{
        Path,
        PathBuf,
    },
};

use ring::{
    aead::{
        AES_256_GCM,
        Aad,
        LessSafeKey,
        NONCE_LEN,
        Nonce,
        UnboundKey,
    },
    digest::{
        SHA256,
        digest,
    },
    rand::{
        SecureRandom,
        SystemRandom,
    },
};
use serde_json::Value;
#[cfg(target_os = "macos")]
use tauri::{
    AppHandle,
    Manager,
    State,
    Url,
    ipc::CapabilityBuilder,
};
use tempfile::NamedTempFile;

type Entries = BTreeMap<String, String>;

const KEY_BYTES: usize = 32;
const MAX_BYTES: usize = 1024 * 1024;

pub(crate) struct SessionCache {
    path: PathBuf,
    key: LessSafeKey,
    origin: String,
}

fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| io::Error::other("Could not generate session randomness"))?;

    Ok(bytes)
}

fn private_file(
    directory: &Path,
    bytes: &[u8],
) -> io::Result<NamedTempFile> {
    // NamedTempFile creates an owner-only file on this same filesystem.
    let mut file = NamedTempFile::new_in(directory)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;

    Ok(file)
}

fn installation_key(directory: &Path) -> io::Result<LessSafeKey> {
    let file = directory.join("session.key");
    if !file.try_exists()? {
        let secret = random::<KEY_BYTES>()?;
        if let Err(error) = private_file(directory, &secret)?.persist_noclobber(&file)
            && error.error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(error.error);
        }
    }

    let key = UnboundKey::new(&AES_256_GCM, &fs::read(file)?).map_err(|_| io::Error::other("Invalid app session key"))?;

    Ok(LessSafeKey::new(key))
}

impl SessionCache {
    fn open(
        directory: &Path,
        origin: String,
    ) -> io::Result<Self> {
        fs::DirBuilder::new().recursive(true).mode(0o700).create(directory)?;
        let scope = digest(&SHA256, origin.as_bytes());
        let mut name = String::new();

        for byte in scope.as_ref() {
            use std::fmt::Write as _;

            write!(name, "{byte:02x}").map_err(io::Error::other)?;
        }

        Ok(Self {
            path: directory.join(name).with_extension("session"),
            key: installation_key(directory)?,
            origin,
        })
    }

    fn read(&self) -> io::Result<Entries> {
        let mut data = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Entries::new()),
            Err(error) => return Err(error),
        };
        let (nonce, payload) = data
            .split_at_mut_checked(NONCE_LEN)
            .ok_or_else(|| io::Error::other("Invalid session header"))?;
        let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| io::Error::other("Invalid session nonce"))?;
        let decoded = self
            .key
            .open_in_place(nonce, Aad::from(self.origin.as_bytes()), payload)
            .map_err(|_| io::Error::other("The app session could not be authenticated"))?;

        serde_json::from_slice(decoded).map_err(|_| io::Error::other("Invalid session data"))
    }

    fn save(
        &self,
        entries: &Entries,
    ) -> io::Result<()> {
        if entries.is_empty() {
            if self.path.try_exists()? {
                fs::remove_file(&self.path)?;
            }

            return Ok(());
        }

        let mut payload = serde_json::to_vec(entries)?;
        if payload.len() > MAX_BYTES {
            return Err(io::Error::other("Session exceeds the storage limit"));
        }

        let nonce = random::<NONCE_LEN>()?;
        self.key
            .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(self.origin.as_bytes()), &mut payload)
            .map_err(|_| io::Error::other("Could not seal the app session"))?;
        let directory = self.path.parent().ok_or_else(|| io::Error::other("Missing session directory"))?;
        let record = [nonce.as_slice(), &payload].concat();
        private_file(directory, &record)?.persist(&self.path).map_err(|error| error.error)?;

        Ok(())
    }

    fn operate(
        &self,
        operation: &str,
        key: Option<String>,
        value: Option<String>,
    ) -> io::Result<Value> {
        let mut entries = self.read()?;

        if operation == "keys" {
            return Ok(Value::from(entries.into_keys().collect::<Vec<_>>()));
        }

        let key = key
            .filter(|key| !key.is_empty() && key.len() <= 4096)
            .ok_or_else(|| io::Error::other("Invalid session key name"))?;

        match operation {
            "get" => return Ok(Value::from(entries.remove(&key))),
            "set" => {
                entries.insert(key, value.ok_or_else(|| io::Error::other("Missing session value"))?);
            },
            "remove" => {
                entries.remove(&key);
            },
            _ => return Err(io::Error::other("Invalid session operation")),
        }

        self.save(&entries)?;

        Ok(Value::Null)
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn install(
    app: &AppHandle,
    web_ui: &Url,
) -> tauri::Result<()> {
    let origin = web_ui.origin().ascii_serialization();
    let directory = app.path().app_data_dir()?.join("sessions");
    app.manage(Mutex::new(SessionCache::open(&directory, origin.clone())?));

    app.add_capability(
        CapabilityBuilder::new("desktop-auth-session")
            .window(crate::MAIN_WINDOW)
            .remote(format!("{origin}/*"))
            .local(false)
            .permission("allow-desktop-session"),
    )
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn desktop_session(
    cache: State<'_, Mutex<SessionCache>>,
    operation: &str,
    key: Option<String>,
    value: Option<String>,
) -> Result<Value, &'static str> {
    cache
        .lock()
        .map_err(|_| "Session cache unavailable")?
        .operate(operation, key, value)
        .map_err(|_| "Could not access the desktop sign-in cache")
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        os::unix::fs::PermissionsExt,
        path::Path,
    };

    use serde_json::json;
    use tempfile::tempdir;

    use super::{
        MAX_BYTES,
        SessionCache,
    };

    fn open(
        directory: &Path,
        origin: &str,
    ) -> SessionCache {
        SessionCache::open(directory, origin.to_owned()).unwrap()
    }

    #[test]
    fn reopens_the_saved_session_and_forgets_it_on_sign_out() {
        let root = tempdir().unwrap();
        let directory = root.path().join("sessions");
        let origin = "https://localhost:3443";
        let item = || Some("test-account".to_owned());
        let value = "synthetic-test-session";
        let cache = open(&directory, origin);
        cache.operate("set", item(), Some(value.to_owned())).unwrap();
        let sealed = fs::read(&cache.path).unwrap();
        assert!(!sealed.windows(value.len()).any(|window| window == value.as_bytes()));

        for path in [&directory, &directory.join("session.key"), &cache.path] {
            assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o077, 0);
        }

        drop(cache);
        let restored = open(&directory, origin);
        assert_eq!(restored.operate("keys", None, None).unwrap(), json!(["test-account"]));
        assert_eq!(restored.operate("get", item(), None).unwrap(), json!(value));
        restored.operate("remove", item(), None).unwrap();
        assert!(!restored.path.exists());
        assert!(open(&directory, origin).operate("get", item(), None).unwrap().is_null());
    }

    #[test]
    fn separates_origins_and_rejects_a_record_from_another_origin() {
        let directory = tempdir().unwrap();
        let first = open(directory.path(), "https://localhost:3443");
        let second = open(directory.path(), "https://localhost:3444");
        first.operate("set", Some("demo".into()), Some("test-only".into())).unwrap();
        assert_eq!(second.operate("keys", None, None).unwrap(), json!([]));
        fs::copy(first.path, &second.path).unwrap();
        assert!(second.read().is_err());
    }

    #[test]
    fn rejects_invalid_updates_without_losing_the_session() {
        let directory = tempdir().unwrap();
        let cache = open(directory.path(), "https://localhost:3443");
        let item = || Some("test".to_owned());
        cache.operate("set", item(), Some("valid".into())).unwrap();
        assert!(cache.operate("set", item(), Some("a".repeat(MAX_BYTES))).is_err());
        assert!(cache.operate("set", item(), None).is_err());
        assert!(cache.operate("other", item(), None).is_err());
        assert_eq!(cache.operate("get", item(), None).unwrap(), json!("valid"));
    }
}
