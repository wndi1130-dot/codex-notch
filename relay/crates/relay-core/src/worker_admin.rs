//! Claude worker accounts: list, add, remove, set default, reset auth, edit max_running,
//! forget limits, and backup/restore in claude-worker's `config.json`.
//!
//! Safety & VSM upgrades (2026-12-02):
//! - All config mutations hold an exclusive OS file lock (`config.lock`, VSM #02), back up the
//!   original bytes first, and replace `config.json` atomically.
//! - Default account is no longer hardcoded to `"worker2"`: `default_account` in `config.json`
//!   (falling back to `"worker2"`, then the first remaining account) can be changed freely, and
//!   both the default account and the last remaining account can be deleted (promoting the next
//!   account to `default_account` automatically when others remain).
//! - Re-adding an account whose previous folder failed to recycle is blocked with `LeftoverFolder`
//!   (VSM #04) so stale credentials are never silently reused.

use crate::files::FileLock;
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::{Serialize, SerializeMap, SerializeSeq, Serializer};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Legacy fallback default account name when `default_account` is absent in `config.json`.
pub const DEFAULT_ACCOUNT: &str = "worker2";
/// `max_running` written for a new account (what the existing accounts have).
pub const NEW_MAX_RUNNING: u64 = 10;
/// Files next to an account's folder in `accounts\`, sent to the recycle bin with it.
pub const SIDE_FILES: [&str; 4] = ["limits.json", "limits.log", "limits.lock", "auth-cache.json"];
/// Limit-only side files recycled by `forget_limits` (equivalent to `claude-worker accounts --forget`).
pub const LIMIT_FILES: [&str; 3] = ["limits.json", "limits.log", "limits.lock"];
/// Names Windows keeps for devices: a folder with such a name cannot be made.
const RESERVED: [&str; 4] = ["con", "prn", "aux", "nul"];
const WRITE_TRIES: u32 = 5;
const WRITE_RETRY_MS: u64 = 100;
const LOCK_TIMEOUT_MS: u64 = 2_000;

pub struct WorkerHome {
    pub root: PathBuf,
}

impl WorkerHome {
    pub fn system(user_home: &Path) -> Self {
        Self { root: user_home.join(".ai-harness").join("state").join("claude-worker") }
    }
    pub fn config_path(&self) -> PathBuf {
        self.root.join("config.json")
    }
    pub fn lock_path(&self) -> PathBuf {
        self.root.join("config.lock")
    }
    pub fn accounts_dir(&self) -> PathBuf {
        self.root.join("accounts")
    }
    pub fn backups_dir(&self) -> PathBuf {
        self.root.join("config-backups")
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct AccountRow {
    pub name: String,
    pub config_dir: String,
    pub max_running: Option<u64>,
    pub folder_exists: bool,
    pub is_default: bool,
    pub dispatch_rank: usize,
    pub excluded: bool,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct RemoveReport {
    pub removed: String,
    pub new_default: Option<String>,
    pub backup: String,
    pub recycled: Vec<String>,
    /// "path — reason" for each file left where it was.
    pub left: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct ResetReport {
    pub account: String,
    pub folder_cleared: bool,
    pub recycled: Vec<String>,
    pub left: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct BackupEntry {
    pub name: String,
    pub size: u64,
    pub mtime_ms: i64,
}

#[derive(Debug)]
pub enum AdminError {
    ConfigMissing(PathBuf),
    ConfigUnreadable(PathBuf, io::Error),
    ConfigBroken(PathBuf, String),
    InvalidName(String, &'static str),
    InvalidValue(&'static str),
    AlreadyExists(String),
    LeftoverFolder(String, PathBuf),
    NoSuchAccount(String),
    DefaultAccount(String),
    LastAccount(String),
    Busy(String),
    LockFailed(PathBuf, io::Error),
    BackupFailed(PathBuf, io::Error),
    WriteFailed(PathBuf, io::Error),
}

impl fmt::Display for AdminError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AdminError::ConfigMissing(p) => write!(f, "클로드 워커 설정 파일이 없어요 ({}).", p.display()),
            AdminError::ConfigUnreadable(p, e) => write!(f, "클로드 워커 설정 파일을 읽지 못했어요 ({}: {e}).", p.display()),
            AdminError::ConfigBroken(p, why) => write!(f, "클로드 워커 설정 파일이 깨져 있어 고치지 않았어요 ({}: {why}).", p.display()),
            AdminError::InvalidName(name, why) => write!(f, "계정 이름 「{name}」은 쓸 수 없어요: {why}."),
            AdminError::InvalidValue(why) => write!(f, "입력값이 올바르지 않아요: {why}."),
            AdminError::AlreadyExists(name) => write!(f, "「{name}」 계정이 이미 있어요."),
            AdminError::LeftoverFolder(name, p) => write!(f, "「{name}」의 이전 폴더가 남아 있어요 ({}). 다른 이름을 쓰거나 폴더를 비운 뒤 추가해 주세요.", p.display()),
            AdminError::NoSuchAccount(name) => write!(f, "「{name}」 계정이 설정에 없어요."),
            AdminError::DefaultAccount(name) => write!(f, "「{name}」은 기본 계정이라 지울 수 없어요."),
            AdminError::LastAccount(name) => write!(f, "「{name}」은 남은 마지막 계정이라 지울 수 없어요."),
            AdminError::Busy(name) => write!(f, "「{name}」 계정의 작업이 돌거나 로그인 중이라 지금은 바꿀 수 없어요."),
            AdminError::LockFailed(p, e) => write!(f, "다른 프로그램이 설정 파일을 고치는 중이에요 ({}: {e}). 잠시 뒤 다시 해 보세요.", p.display()),
            AdminError::BackupFailed(p, e) => write!(f, "설정 백업을 만들지 못해 바꾸지 않았어요 ({}: {e}).", p.display()),
            AdminError::WriteFailed(p, e) => write!(f, "설정 파일을 쓰지 못했어요 ({}: {e}). 잠시 뒤 다시 해 보세요.", p.display()),
        }
    }
}

impl std::error::Error for AdminError {}

// ---------------------------------------------------------------------------------------------
// Order-preserving JSON value so unknown fields and key ordering in config.json never churn.

#[derive(Debug, Clone, PartialEq)]
enum Json {
    Null,
    Bool(bool),
    Num(serde_json::Number),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(m) => m.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }
    fn as_u64(&self) -> Option<u64> {
        match self {
            Json::Num(n) => n.as_u64(),
            _ => None,
        }
    }
}

struct JsonVisitor;

impl<'de> Visitor<'de> for JsonVisitor {
    type Value = Json;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_unit<E>(self) -> Result<Json, E> {
        Ok(Json::Null)
    }
    fn visit_bool<E>(self, v: bool) -> Result<Json, E> {
        Ok(Json::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Json, E> {
        Ok(Json::Num(v.into()))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Json, E> {
        Ok(Json::Num(v.into()))
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Json, E> {
        serde_json::Number::from_f64(v).map(Json::Num).ok_or_else(|| E::custom("number out of range"))
    }
    fn visit_str<E>(self, v: &str) -> Result<Json, E> {
        Ok(Json::Str(v.to_string()))
    }
    fn visit_string<E>(self, v: String) -> Result<Json, E> {
        Ok(Json::Str(v))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Json, A::Error> {
        let mut out = Vec::new();
        while let Some(v) = seq.next_element()? {
            out.push(v);
        }
        Ok(Json::Arr(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
        let mut out = Vec::new();
        while let Some((k, v)) = map.next_entry::<String, Json>()? {
            out.push((k, v));
        }
        Ok(Json::Obj(out))
    }
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Json, D::Error> {
        d.deserialize_any(JsonVisitor)
    }
}

impl Serialize for Json {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Json::Null => s.serialize_unit(),
            Json::Bool(b) => s.serialize_bool(*b),
            Json::Num(n) => n.serialize(s),
            Json::Str(v) => s.serialize_str(v),
            Json::Arr(items) => {
                let mut seq = s.serialize_seq(Some(items.len()))?;
                for v in items {
                    seq.serialize_element(v)?;
                }
                seq.end()
            }
            Json::Obj(entries) => {
                let mut map = s.serialize_map(Some(entries.len()))?;
                for (k, v) in entries {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}

fn to_bytes(v: &Json) -> Result<Vec<u8>, String> {
    let mut out = serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?;
    out.push(b'\n');
    Ok(out)
}

// ---------------------------------------------------------------------------------------------

struct Loaded {
    bytes: Vec<u8>,
    root: Json,
}

fn acquire_lock(home: &WorkerHome) -> Result<FileLock, AdminError> {
    let p = home.lock_path();
    FileLock::acquire(&p, LOCK_TIMEOUT_MS).map_err(|e| AdminError::LockFailed(p, e))
}

fn parse_config_bytes(path: &Path, bytes: Vec<u8>) -> Result<Loaded, AdminError> {
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    let root: Json = serde_json::from_slice(body).map_err(|e| AdminError::ConfigBroken(path.to_path_buf(), e.to_string()))?;
    match &root {
        Json::Obj(_) => {}
        _ => return Err(AdminError::ConfigBroken(path.to_path_buf(), "맨 위가 객체가 아님".into())),
    }
    match root.get("accounts") {
        None | Some(Json::Obj(_)) => {}
        Some(_) => return Err(AdminError::ConfigBroken(path.to_path_buf(), "accounts 칸이 객체가 아님".into())),
    }
    for key in ["dispatch_order", "dispatch_excluded"] {
        if let Some(value) = root.get(key) {
            if !matches!(value, Json::Arr(items) if items.iter().all(|v| v.as_str().is_some())) {
                return Err(AdminError::ConfigBroken(path.to_path_buf(), format!("{key} 형식 오류")));
            }
        }
    }
    Ok(Loaded { bytes, root })
}

fn load(home: &WorkerHome) -> Result<Loaded, AdminError> {
    let path = home.config_path();
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(AdminError::ConfigMissing(path)),
        Err(e) => return Err(AdminError::ConfigUnreadable(path, e)),
    };
    parse_config_bytes(&path, bytes)
}

fn field_names(root: &Json, key: &str) -> Vec<String> {
    match root.get(key) {
        Some(Json::Arr(items)) => items.iter().filter_map(Json::as_str).map(str::to_owned).collect(),
        _ => Vec::new(),
    }
}

fn dispatch_order(root: &Json) -> Vec<String> {
    let Some(Json::Obj(accounts)) = root.get("accounts") else { return Vec::new() };
    let mut remaining: std::collections::BTreeSet<_> = accounts.iter().map(|(name, _)| name.clone()).collect();
    let mut order = Vec::new();
    let preferred = root.get("default_account").and_then(Json::as_str).unwrap_or(DEFAULT_ACCOUNT);
    for name in field_names(root, "dispatch_order").into_iter().chain([preferred.to_owned(), DEFAULT_ACCOUNT.to_owned()]) {
        if remaining.remove(&name) {
            order.push(name);
        }
    }
    order.extend(remaining);
    order
}

fn effective_default(root: &Json) -> Option<String> {
    let excluded = field_names(root, "dispatch_excluded");
    dispatch_order(root).into_iter().find(|name| !excluded.contains(name))
}

fn save_order(root: &mut Json, order: &[String], excluded: &[String]) {
    let names = |values: &[String]| Json::Arr(values.iter().cloned().map(Json::Str).collect());
    set_top_field(root, "dispatch_order", Some(names(order)));
    set_top_field(root, "dispatch_excluded", Some(names(excluded)));
    let next = order.iter().find(|name| !excluded.contains(name)).cloned();
    set_top_field(root, "default_account", next.map(Json::Str));
}

fn check_dispatch_version(order: &[String], excluded: &[String], expected: &[String]) -> Result<(), AdminError> {
    let signature: Vec<_> = order.iter().map(|n| if excluded.contains(n) { format!("-{n}") } else { format!("+{n}") }).collect();
    if signature != expected {
        return Err(AdminError::InvalidValue("다른 곳에서 배정 설정을 바꿨어요. 새 순서를 확인해 주세요."));
    }
    Ok(())
}

pub fn change_dispatch(home: &WorkerHome, name: &str, action: &str, expected: &[String], now_ms: i64) -> Result<(), AdminError> {
    let _lock = acquire_lock(home)?;
    let mut cfg = load(home)?;
    let mut order = dispatch_order(&cfg.root);
    let mut excluded = field_names(&cfg.root, "dispatch_excluded");
    check_dispatch_version(&order, &excluded, expected)?;
    let i = order.iter().position(|n| n == name).ok_or_else(|| AdminError::NoSuchAccount(name.into()))?;
    match action {
        "first" if !excluded.contains(&order[i]) => order[..=i].rotate_right(1),
        "up" if i > 0 => order.swap(i, i - 1),
        "down" if i + 1 < order.len() => order.swap(i, i + 1),
        "exclude" if !excluded.contains(&name.to_owned()) => excluded.push(name.to_owned()),
        "include" => excluded.retain(|n| n != name),
        _ => return Err(AdminError::InvalidValue("배정 변경을 적용할 수 없어요.")),
    }
    backup(home, &cfg.bytes, now_ms)?;
    save_order(&mut cfg.root, &order, &excluded);
    write_config(home, &cfg.root)
}

fn set_top_field(root: &mut Json, key: &str, value: Option<Json>) {
    let Json::Obj(top) = root else { return };
    if let Some(val) = value {
        if let Some((_, slot)) = top.iter_mut().find(|(k, _)| k == key) {
            *slot = val;
        } else {
            // Place right after `accounts` when possible for tidy readability.
            let pos = top.iter().position(|(k, _)| k == "accounts").map(|i| i + 1).unwrap_or(top.len());
            top.insert(pos, (key.to_string(), val));
        }
    } else {
        top.retain(|(k, _)| k != key);
    }
}

fn rows_of(root: &Json) -> Vec<AccountRow> {
    let Some(Json::Obj(accounts)) = root.get("accounts") else { return Vec::new() };
    let def = effective_default(root);
    let order = dispatch_order(root);
    let excluded = field_names(root, "dispatch_excluded");
    accounts
        .iter()
        .map(|(name, a)| {
            let config_dir = a.get("config_dir").and_then(Json::as_str).unwrap_or("").to_string();
            AccountRow {
                name: name.clone(),
                folder_exists: !config_dir.trim().is_empty() && Path::new(&config_dir).is_dir(),
                config_dir,
                max_running: a.get("max_running").and_then(Json::as_u64),
                is_default: def.as_deref() == Some(name.as_str()),
                dispatch_rank: order.iter().position(|n| n == name).unwrap_or(order.len()) + 1,
                excluded: excluded.contains(name),
            }
        })
        .collect()
}

pub fn list_accounts(home: &WorkerHome) -> Result<Vec<AccountRow>, AdminError> {
    Ok(rows_of(&load(home)?.root))
}

pub fn suggest_name(rows: &[AccountRow]) -> String {
    (2u64..).map(|n| format!("worker{n}")).find(|c| !rows.iter().any(|r| r.name.eq_ignore_ascii_case(c))).unwrap_or_else(|| "worker".into())
}

fn is_reserved(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if RESERVED.contains(&lower.as_str()) {
        return true;
    }
    match (lower.get(..3), lower.get(3..)) {
        (Some("com" | "lpt"), Some(d)) => d.len() == 1 && d.as_bytes()[0].is_ascii_digit() && d != "0",
        _ => false,
    }
}

pub fn validate_new_name(name: &str, rows: &[AccountRow]) -> Result<(), AdminError> {
    let bad = |why| Err(AdminError::InvalidName(name.to_string(), why));
    if name.is_empty() {
        return bad("이름이 비어 있음");
    }
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return bad("영문·숫자·_·- 만 쓸 수 있음");
    }
    if name.len() > 32 {
        return bad("32자보다 김");
    }
    if is_reserved(name) {
        return bad("Windows 가 장치 이름으로 쓰는 이름임");
    }
    if let Some(r) = rows.iter().find(|r| r.name.eq_ignore_ascii_case(name)) {
        return Err(AdminError::AlreadyExists(r.name.clone()));
    }
    Ok(())
}

fn backup_name(now_ms: i64, n: u32) -> String {
    let secs = now_ms.div_euclid(1000);
    let z = secs.div_euclid(86_400) + 719_468;
    let rem = secs.rem_euclid(86_400);
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    let suffix = if n <= 1 { String::new() } else { format!("-{n}") };
    format!("config-{y:04}{m:02}{d:02}-{:02}{:02}{:02}{suffix}.json", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn backup(home: &WorkerHome, bytes: &[u8], now_ms: i64) -> Result<PathBuf, AdminError> {
    let dir = home.backups_dir();
    fs::create_dir_all(&dir).map_err(|e| AdminError::BackupFailed(dir.clone(), e))?;
    let mut n = 1;
    loop {
        let path = dir.join(backup_name(now_ms, n));
        let file = fs::OpenOptions::new().write(true).create_new(true).open(&path);
        match file {
            Ok(mut f) => {
                return io::Write::write_all(&mut f, bytes).and_then(|_| f.sync_all()).map(|_| path.clone()).map_err(|e| AdminError::BackupFailed(path, e));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists && n < 100 => n += 1,
            Err(e) => return Err(AdminError::BackupFailed(path, e)),
        }
    }
}

fn write_config(home: &WorkerHome, root: &Json) -> Result<(), AdminError> {
    let path = home.config_path();
    let bytes = to_bytes(root).map_err(|e| AdminError::WriteFailed(path.clone(), io::Error::other(e)))?;
    let mut tries = 0;
    loop {
        tries += 1;
        match crate::files::write_atomic(&path, &bytes) {
            Ok(()) => return Ok(()),
            Err(e) if tries >= WRITE_TRIES => return Err(AdminError::WriteFailed(path, e)),
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(WRITE_RETRY_MS)),
        }
    }
}

fn accounts_mut(root: &mut Json) -> Option<&mut Vec<(String, Json)>> {
    let Json::Obj(top) = root else { return None };
    if !top.iter().any(|(k, _)| k == "accounts") {
        top.push(("accounts".into(), Json::Obj(Vec::new())));
    }
    match top.iter_mut().find(|(k, _)| k == "accounts") {
        Some((_, Json::Obj(m))) => Some(m),
        _ => None,
    }
}

/// Adds `{"config_dir": "<accounts_dir>/<name>", "max_running": 10}` at the end of `accounts`.
/// Rejects if a leftover folder at `accounts/<name>` still exists on disk (VSM #04).
pub fn add_account(home: &WorkerHome, name: &str, now_ms: i64) -> Result<AccountRow, AdminError> {
    let _lock = acquire_lock(home)?;
    let mut cfg = load(home)?;
    let rows = rows_of(&cfg.root);
    validate_new_name(name, &rows)?;
    let folder = home.accounts_dir().join(name);
    if fs::symlink_metadata(&folder).is_ok() {
        return Err(AdminError::LeftoverFolder(name.to_string(), folder));
    }
    let config_dir = folder.to_string_lossy().replace('\\', "/");
    let entry = Json::Obj(vec![("config_dir".into(), Json::Str(config_dir.clone())), ("max_running".into(), Json::Num(NEW_MAX_RUNNING.into()))]);
    let was_empty = rows.is_empty();
    backup(home, &cfg.bytes, now_ms)?;
    let path = home.config_path();
    let accounts = accounts_mut(&mut cfg.root).ok_or_else(|| AdminError::ConfigBroken(path, "accounts 칸이 객체가 아님".into()))?;
    accounts.push((name.to_string(), entry));
    if was_empty {
        set_top_field(&mut cfg.root, "default_account", Some(Json::Str(name.to_string())));
    }
    write_config(home, &cfg.root)?;
    rows_of(&cfg.root).into_iter().find(|r| r.name == name).ok_or_else(|| AdminError::NoSuchAccount(name.into()))
}

/// Designates an existing account as `default_account` in `config.json`.
pub fn set_default_account(home: &WorkerHome, name: &str, now_ms: i64) -> Result<String, AdminError> {
    let _lock = acquire_lock(home)?;
    let mut cfg = load(home)?;
    let rows = rows_of(&cfg.root);
    if !rows.iter().any(|r| r.name == name) {
        return Err(AdminError::NoSuchAccount(name.to_string()));
    }
    backup(home, &cfg.bytes, now_ms)?;
    let excluded = field_names(&cfg.root, "dispatch_excluded");
    if excluded.iter().any(|n| n == name) {
        return Err(AdminError::InvalidValue("먼저 배정 제외를 해제해 주세요."));
    }
    let mut order = dispatch_order(&cfg.root);
    order.retain(|n| n != name);
    order.insert(0, name.to_string());
    save_order(&mut cfg.root, &order, &excluded);
    write_config(home, &cfg.root)?;
    Ok(name.to_string())
}

/// Updates `max_running` (1..=64) for an existing account.
pub fn update_max_running(home: &WorkerHome, name: &str, max_running: u64, now_ms: i64) -> Result<u64, AdminError> {
    if !(1..=64).contains(&max_running) {
        return Err(AdminError::InvalidValue("동시 실행 수는 1~64 사이여야 해요"));
    }
    let _lock = acquire_lock(home)?;
    let mut cfg = load(home)?;
    let path = home.config_path();
    let exists = rows_of(&cfg.root).iter().any(|r| r.name == name);
    if !exists {
        return Err(AdminError::NoSuchAccount(name.to_string()));
    }
    backup(home, &cfg.bytes, now_ms)?;
    let accounts = accounts_mut(&mut cfg.root).ok_or_else(|| AdminError::ConfigBroken(path, "accounts 칸이 객체가 아님".into()))?;
    if let Some((_, Json::Obj(fields))) = accounts.iter_mut().find(|(k, _)| k == name) {
        if let Some((_, val)) = fields.iter_mut().find(|(k, _)| k == "max_running") {
            *val = Json::Num(max_running.into());
        } else {
            fields.push(("max_running".into(), Json::Num(max_running.into())));
        }
    }
    write_config(home, &cfg.root)?;
    Ok(max_running)
}

const OUTSIDE: &str = "계정 폴더가 정해진 자리 밖이라 그대로 둠";

fn owned_folder(home: &WorkerHome, name: &str, config_dir: &str, others: &[AccountRow]) -> Result<Option<PathBuf>, String> {
    if config_dir.trim().is_empty() {
        return Ok(None);
    }
    let p = PathBuf::from(config_dir.trim());
    if !p.is_absolute() {
        return Err(OUTSIDE.into());
    }
    let meta = match fs::symlink_metadata(&p) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("계정 폴더를 확인하지 못해 그대로 둠: {e}")),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(OUTSIDE.into());
    }
    let canon = fs::canonicalize(&p).map_err(|e| format!("계정 폴더를 확인하지 못해 그대로 둠: {e}"))?;
    let base = fs::canonicalize(home.accounts_dir()).map_err(|_| OUTSIDE.to_string())?;
    let at_place = canon.parent() == Some(base.as_path()) && canon.file_name().is_some_and(|f| f.to_string_lossy().eq_ignore_ascii_case(name));
    if !at_place {
        return Err(OUTSIDE.into());
    }
    if let Some(other) = others.iter().find(|o| !o.config_dir.trim().is_empty() && fs::canonicalize(o.config_dir.trim()).is_ok_and(|c| c == canon)) {
        return Err(format!("「{}」 계정도 같은 폴더를 써서 그대로 둠", other.name));
    }
    Ok(Some(p))
}

fn recycle_account_files(
    home: &WorkerHome,
    name: &str,
    config_dir: &str,
    others: &[AccountRow],
    side_list: &[&str],
    include_folder: bool,
    recycle: &dyn Fn(&Path) -> io::Result<()>,
) -> (Vec<String>, Vec<String>, bool) {
    let mut targets = Vec::new();
    let mut left = Vec::new();
    let mut folder_target: Option<PathBuf> = None;
    let mut folder_cleared = true;
    if include_folder {
        match owned_folder(home, name, config_dir, others) {
            Ok(Some(p)) => {
                folder_target = Some(p.clone());
                targets.push(p);
            }
            Ok(None) => {}
            Err(why) => {
                folder_cleared = false;
                left.push(format!("{config_dir} — {why}"));
            }
        }
    }
    // P1-10: only touch side files if account name passes strict validation (blocks path traversal from tampered config).
    if validate_new_name(name, &[]).is_ok() {
        let base_canon = fs::canonicalize(home.accounts_dir()).ok();
        for side in side_list {
            let p = home.accounts_dir().join(format!("{name}.{side}"));
            if fs::symlink_metadata(&p).is_ok() {
                if let (Some(base), Ok(pc)) = (&base_canon, fs::canonicalize(&p)) {
                    if !pc.starts_with(base) {
                        left.push(format!("{} — accounts 폴더 밖이라 그대로 둠", p.display()));
                        continue;
                    }
                }
                targets.push(p);
            }
        }
    }
    let mut recycled = Vec::new();
    for p in targets {
        match recycle(&p) {
            Ok(()) => recycled.push(p.display().to_string()),
            Err(e) => {
                if folder_target.as_ref() == Some(&p) {
                    folder_cleared = false;
                }
                left.push(format!("{} — 휴지통으로 보내지 못함: {e}", p.display()));
            }
        }
    }
    (recycled, left, folder_cleared)
}

/// Removes any account (including the default account or the last remaining account!) once idle,
/// promoting the next remaining account to `default_account` if the removed account was default.
pub fn remove_account(home: &WorkerHome, name: &str, busy: &[String], now_ms: i64, recycle: &dyn Fn(&Path) -> io::Result<()>) -> Result<RemoveReport, AdminError> {
    remove_account_checked(home, name, busy, now_ms, recycle, None)
}

pub fn remove_account_checked(home: &WorkerHome, name: &str, busy: &[String], now_ms: i64, recycle: &dyn Fn(&Path) -> io::Result<()>, expected: Option<&[String]>) -> Result<RemoveReport, AdminError> {
    let _lock = acquire_lock(home)?;
    let mut cfg = load(home)?;
    let rows = rows_of(&cfg.root);
    let Some(row) = rows.iter().find(|r| r.name == name).cloned() else { return Err(AdminError::NoSuchAccount(name.to_string())) };
    if busy.iter().any(|b| b == name) {
        return Err(AdminError::Busy(name.to_string()));
    }
    let mut order = dispatch_order(&cfg.root);
    let mut excluded = field_names(&cfg.root, "dispatch_excluded");
    if let Some(snapshot) = expected {
        check_dispatch_version(&order, &excluded, snapshot)?;
    }
    order.retain(|n| n != name);
    excluded.retain(|n| n != name);
    let backup_path = backup(home, &cfg.bytes, now_ms)?;
    let path = home.config_path();
    let accounts = accounts_mut(&mut cfg.root).ok_or_else(|| AdminError::ConfigBroken(path, "accounts 칸이 객체가 아님".into()))?;
    accounts.retain(|(k, _)| k != name);
    save_order(&mut cfg.root, &order, &excluded);
    let new_default = effective_default(&cfg.root);
    write_config(home, &cfg.root)?;

    let others: Vec<AccountRow> = rows.into_iter().filter(|r| r.name != name).collect();
    let (recycled, left, _) = recycle_account_files(home, name, &row.config_dir, &others, &SIDE_FILES, true, recycle);
    Ok(RemoveReport { removed: name.to_string(), new_default, backup: backup_path.display().to_string(), recycled, left })
}

/// Keeps the account slot in `config.json`, but moves its auth folder & side files to the Recycle
/// Bin so the user can immediately sign in with a fresh Google/Claude account.
pub fn reset_account_auth(home: &WorkerHome, name: &str, busy: &[String], recycle: &dyn Fn(&Path) -> io::Result<()>) -> Result<ResetReport, AdminError> {
    let _lock = acquire_lock(home)?;
    let cfg = load(home)?;
    let rows = rows_of(&cfg.root);
    let Some(row) = rows.iter().find(|r| r.name == name).cloned() else { return Err(AdminError::NoSuchAccount(name.to_string())) };
    if busy.iter().any(|b| b == name) {
        return Err(AdminError::Busy(name.to_string()));
    }
    let others: Vec<AccountRow> = rows.into_iter().filter(|r| r.name != name).collect();
    let (recycled, left, folder_cleared) = recycle_account_files(home, name, &row.config_dir, &others, &SIDE_FILES, true, recycle);
    Ok(ResetReport { account: name.to_string(), folder_cleared, recycled, left })
}

/// Recycles only the cached limit gate files (`limits.json`, `limits.log`, `limits.lock`) for an
/// account (equivalent to `claude-worker accounts --forget <name>`).
pub fn forget_limits(home: &WorkerHome, name: &str, recycle: &dyn Fn(&Path) -> io::Result<()>) -> Result<ResetReport, AdminError> {
    let _lock = acquire_lock(home)?;
    let cfg = load(home)?;
    let rows = rows_of(&cfg.root);
    let Some(row) = rows.iter().find(|r| r.name == name).cloned() else { return Err(AdminError::NoSuchAccount(name.to_string())) };
    let (recycled, left, folder_cleared) = recycle_account_files(home, name, &row.config_dir, &[], &LIMIT_FILES, false, recycle);
    Ok(ResetReport { account: name.to_string(), folder_cleared, recycled, left })
}

/// Strict check matching only generated `config-YYYYMMDD-HHMMSS*.json` backup file names (P2-01).
fn valid_backup_name(name: &str) -> bool {
    let Some(stem) = name.strip_prefix("config-").and_then(|s| s.strip_suffix(".json")) else {
        return false;
    };
    !stem.is_empty() && stem.len() <= 40 && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Lists recent backups in `config-backups/`, newest first (at most 20).
pub fn list_backups(home: &WorkerHome) -> Vec<BackupEntry> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(home.backups_dir()) else { return out };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !valid_backup_name(&name) {
            continue;
        }
        if let Some(st) = crate::files::entry_stamp(&e) {
            out.push(BackupEntry { name, size: st.len, mtime_ms: st.mtime_ms });
        }
    }
    out.sort_by(|a, b| b.mtime_ms.cmp(&a.mtime_ms).then_with(|| b.name.cmp(&a.name)));
    out.truncate(20);
    out
}

/// Restores a named backup file from `config-backups/` (backing up the current config first).
pub fn restore_backup(home: &WorkerHome, file_name: &str, now_ms: i64) -> Result<String, AdminError> {
    if !valid_backup_name(file_name) {
        return Err(AdminError::InvalidValue("백업 파일 이름이 올바르지 않아요"));
    }
    let _lock = acquire_lock(home)?;
    let backups_canon = fs::canonicalize(home.backups_dir()).map_err(|e| AdminError::ConfigUnreadable(home.backups_dir(), e))?;
    let src = home.backups_dir().join(file_name);
    let src_canon = match fs::canonicalize(&src) {
        Ok(c) => c,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(AdminError::ConfigMissing(src)),
        Err(e) => return Err(AdminError::ConfigUnreadable(src, e)),
    };
    if !src_canon.starts_with(&backups_canon) {
        return Err(AdminError::InvalidValue("백업 폴더 밖의 파일은 복원할 수 없어요"));
    }
    let bytes = match fs::read(&src_canon) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(AdminError::ConfigMissing(src)),
        Err(e) => return Err(AdminError::ConfigUnreadable(src, e)),
    };
    // Validate the backup (including account names, P1-10) before overwriting live config.json.
    let parsed = parse_config_bytes(&src_canon, bytes)?;
    for row in rows_of(&parsed.root) {
        if validate_new_name(&row.name, &[]).is_err() {
            return Err(AdminError::ConfigBroken(src_canon, format!("백업에 올바르지 않은 계정 이름이 들어 있어요: {}", row.name)));
        }
    }
    // P2-02: fail closed if live config.json exists but cannot be read for pre-restore backup.
    match fs::read(home.config_path()) {
        Ok(cur) => {
            backup(home, &cur, now_ms)?;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(AdminError::ConfigUnreadable(home.config_path(), e)),
    }
    write_config(home, &parsed.root)?;
    Ok(file_name.to_string())
}

fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

pub fn login_command(script: &Path, name: &str, status_only: bool) -> (PathBuf, Vec<String>) {
    let system_root = std::env::var_os("SystemRoot").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let exe = system_root.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    let command = format!(
        "& {} {}{}; Write-Host ''; Write-Host ('[relay] 끝났어요 (exit ' + $LASTEXITCODE + ') - 이 창은 닫아도 돼요')",
        ps_quote(&script.to_string_lossy()),
        ps_quote(name),
        if status_only { " -Status" } else { "" }
    );
    let args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-Command"].iter().map(|s| s.to_string()).chain(std::iter::once(command)).collect();
    (exe, args)
}

fn quote_arg(arg: &str, out: &mut String) {
    if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\u{b}', '"']) {
        out.push_str(arg);
        return;
    }
    out.push('"');
    let mut backslashes = 0usize;
    for c in arg.chars() {
        if c == '\\' {
            backslashes += 1;
        } else {
            if c == '"' {
                out.extend(std::iter::repeat_n('\\', backslashes + 1));
            }
            backslashes = 0;
        }
        out.push(c);
    }
    out.extend(std::iter::repeat_n('\\', backslashes));
    out.push('"');
}

pub fn command_line(program: &Path, args: &[String]) -> String {
    let mut out = format!("\"{}\"", program.display());
    for a in args {
        out.push(' ');
        quote_arg(a, &mut out);
    }
    out
}

#[cfg(windows)]
pub fn open_console(program: &Path, args: &[String]) -> io::Result<u32> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED};
    use windows_sys::Win32::System::Threading::{CreateProcessW, CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_CONSOLE, PROCESS_INFORMATION, STARTUPINFOW};

    let wide = |s: &std::ffi::OsStr| -> io::Result<Vec<u16>> {
        let mut v: Vec<u16> = s.encode_wide().collect();
        if v.contains(&0) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "경로나 인자에 NUL 문자가 있음"));
        }
        v.push(0);
        Ok(v)
    };
    let app = wide(program.as_os_str())?;
    let line = wide(std::ffi::OsStr::new(&command_line(program, args)))?;

    let spawn = |flags: u32| -> io::Result<u32> {
        let mut cmd = line.clone();
        let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { CreateProcessW(app.as_ptr(), cmd.as_mut_ptr(), std::ptr::null(), std::ptr::null(), 0, flags, std::ptr::null(), std::ptr::null(), &si, &mut pi) };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        unsafe {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
        Ok(pi.dwProcessId)
    };
    match spawn(CREATE_NEW_CONSOLE | CREATE_BREAKAWAY_FROM_JOB) {
        Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => spawn(CREATE_NEW_CONSOLE),
        other => other,
    }
}

#[cfg(windows)]
pub fn recycle(path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FO_DELETE, SHFILEOPSTRUCTW};

    fs::symlink_metadata(path).map_err(|e| io::Error::new(io::ErrorKind::NotFound, format!("{}: {e}", path.display())))?;
    let full = std::path::absolute(path)?;
    let text = full.to_string_lossy();
    let plain = match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => full.clone(),
    };
    let mut from: Vec<u16> = plain.as_os_str().encode_wide().collect();
    if from.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "경로에 NUL 문자가 있음"));
    }
    from.extend([0, 0]);
    let mut op = SHFILEOPSTRUCTW {
        hwnd: std::ptr::null_mut(),
        wFunc: FO_DELETE,
        pFrom: from.as_ptr(),
        pTo: std::ptr::null(),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT) as u16,
        fAnyOperationsAborted: 0,
        hNameMappings: std::ptr::null_mut(),
        lpszProgressTitle: std::ptr::null(),
    };
    let rc = unsafe { SHFileOperationW(&mut op) };
    if rc != 0 {
        return Err(io::Error::other(format!("휴지통으로 보내지 못함 (SHFileOperationW 0x{rc:x}): {}", plain.display())));
    }
    if op.fAnyOperationsAborted != 0 {
        return Err(io::Error::other(format!("휴지통 보내기가 중간에 멈춤: {}", plain.display())));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use std::cell::RefCell;

    const NOW: i64 = 1_800_000_000_000;

    fn home(tag: &str) -> (TempDir, WorkerHome) {
        let d = TempDir::new(tag);
        let h = WorkerHome { root: d.path().to_path_buf() };
        let acc = h.accounts_dir().to_string_lossy().replace('\\', "/");
        let cfg = format!(
            "{{\n  \"claude_exe\": \"C:/x/claude.exe\",\n  \"accounts\": {{\n    \"worker2\": {{ \"config_dir\": \"{acc}/worker2\", \"max_running\": 10 }},\n    \"ultra\": {{ \"config_dir\": \"{acc}/ultra\", \"max_running\": 10, \"zeta\": 1, \"alpha\": 2 }}\n  }},\n  \"exa_search_exe\": \"C:/x/exa-search.exe\",\n  \"zz_unknown\": {{ \"b\": [1, 2.5, null, true], \"a\": \"한글\" }}\n}}\n"
        );
        d.write("config.json", &cfg);
        fs::create_dir_all(h.accounts_dir().join("worker2")).unwrap();
        (d, h)
    }

    fn row(name: &str) -> AccountRow {
        AccountRow { name: name.into(), config_dir: String::new(), max_running: None, folder_exists: false, dispatch_rank: 1, excluded: false, is_default: name == DEFAULT_ACCOUNT }
    }

    fn no_recycle(_: &Path) -> io::Result<()> {
        panic!("recycle must not be called")
    }

    fn backups(h: &WorkerHome) -> usize {
        fs::read_dir(h.backups_dir()).map(|r| r.count()).unwrap_or(0)
    }

    #[test]
    fn dispatch_priority_and_exclusion_survive_reload_and_removal() {
        let (_d, h) = home("wa-dispatch");
        let initial = ["+worker2".to_owned(), "+ultra".to_owned()];
        change_dispatch(&h, "ultra", "up", &initial, NOW).unwrap();
        assert!(change_dispatch(&h, "ultra", "exclude", &initial, NOW + 1).is_err());
        let next = ["+ultra".to_owned(), "+worker2".to_owned()];
        change_dispatch(&h, "ultra", "exclude", &next, NOW + 2).unwrap();
        let rows = list_accounts(&h).unwrap();
        assert!(rows[0].is_default && rows[1].excluded && rows[1].dispatch_rank == 1);
        assert!(set_default_account(&h, "ultra", NOW + 3).is_err());
        let before = fs::read(h.config_path()).unwrap();
        assert!(remove_account_checked(&h, "worker2", &[], NOW + 4, &|_| panic!("stale deletion"), Some(&next)).is_err());
        assert_eq!(before, fs::read(h.config_path()).unwrap());
        let report = remove_account(&h, "worker2", &[], NOW + 4, &|_| Ok(())).unwrap();
        assert_eq!(report.new_default, None);
        change_dispatch(&h, "ultra", "include", &["-ultra".into()], NOW + 5).unwrap();
        assert!(list_accounts(&h).unwrap()[0].is_default);
    }

    #[test]
    fn list_keeps_config_order() {
        let (_d, h) = home("wa-list");
        let rows = list_accounts(&h).unwrap();
        assert_eq!(rows.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), vec!["worker2", "ultra"]);
        assert!(rows[0].is_default && rows[0].folder_exists);
        assert!(!rows[1].is_default && !rows[1].folder_exists);
        assert_eq!(rows[1].max_running, Some(10));
        assert!(rows[1].config_dir.ends_with("/accounts/ultra"));
    }

    #[test]
    fn missing_and_broken_config() {
        let d = TempDir::new("wa-missing");
        let h = WorkerHome { root: d.path().to_path_buf() };
        assert!(matches!(list_accounts(&h), Err(AdminError::ConfigMissing(_))));
        d.write("config.json", "{\"accounts\": {\"a\": ");
        assert!(matches!(list_accounts(&h), Err(AdminError::ConfigBroken(..))));
        d.write("config.json", "[1]");
        assert!(matches!(list_accounts(&h), Err(AdminError::ConfigBroken(..))));
        d.write("config.json", "{\"accounts\": 3}");
        assert!(matches!(list_accounts(&h), Err(AdminError::ConfigBroken(..))));
        d.write("config.json", "\u{feff}{}");
        assert_eq!(list_accounts(&h).unwrap(), Vec::new());
    }

    #[test]
    fn suggests_smallest_free_number() {
        assert_eq!(suggest_name(&[]), "worker2");
        assert_eq!(suggest_name(&[row("worker2"), row("ultra")]), "worker3");
        assert_eq!(suggest_name(&[row("worker2"), row("Worker3"), row("worker5")]), "worker4");
    }

    #[test]
    fn name_rules() {
        let rows = [row("worker2"), row("ultra")];
        for bad in ["", "한글", "a b", "a.b", "a/b", &"x".repeat(33), "con", "NUL", "Com1", "lpt9", "aux"] {
            assert!(matches!(validate_new_name(bad, &rows), Err(AdminError::InvalidName(..))), "{bad:?}");
        }
        assert!(matches!(validate_new_name("ULTRA", &rows), Err(AdminError::AlreadyExists(n)) if n == "ultra"));
        for good in ["worker3", "a", "A_b-9", &"x".repeat(32), "com", "com10", "lpt0", "console"] {
            assert!(validate_new_name(good, &rows).is_ok(), "{good:?}");
        }
    }

    #[test]
    fn add_keeps_everything_else_backs_up_and_blocks_leftover_folder() {
        let (_d, h) = home("wa-add");
        let before = fs::read(h.config_path()).unwrap();
        let r = add_account(&h, "worker3", NOW).unwrap();
        let acc = h.accounts_dir().to_string_lossy().replace('\\', "/");
        assert_eq!(r, AccountRow { name: "worker3".into(), config_dir: format!("{acc}/worker3"), max_running: Some(10), folder_exists: false, dispatch_rank: 3, excluded: false, is_default: false });

        let text = fs::read_to_string(h.config_path()).unwrap();
        assert!(text.contains("\"worker3\""));
        assert!(text.contains("\"a\": \"한글\""));
        assert!(!text.starts_with('\u{feff}'));

        let names: Vec<String> = fs::read_dir(h.backups_dir()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec![backup_name(NOW, 1)]);
        assert_eq!(fs::read(h.backups_dir().join(&names[0])).unwrap(), before);

        // VSM #04: leftover folder blocks silent credential reuse.
        fs::create_dir_all(h.accounts_dir().join("stale")).unwrap();
        assert!(matches!(add_account(&h, "stale", NOW), Err(AdminError::LeftoverFolder(..))));

        assert!(matches!(add_account(&h, "worker3", NOW), Err(AdminError::AlreadyExists(_))));
        assert_eq!(backups(&h), 1);
        add_account(&h, "worker4", NOW).unwrap();
        assert_eq!(backups(&h), 2);
    }

    #[test]
    fn default_account_can_be_changed_and_deleted_with_auto_promotion() {
        let (_d, h) = home("wa-def-del");
        // Set ultra as default.
        set_default_account(&h, "ultra", NOW).unwrap();
        let rows = list_accounts(&h).unwrap();
        assert!(!rows[0].is_default && rows[1].is_default);

        // Delete default (ultra) -> promotes worker2!
        let r = remove_account(&h, "ultra", &[], NOW + 1000, &|_| Ok(())).unwrap();
        assert_eq!(r.removed, "ultra");
        assert_eq!(r.new_default.as_deref(), Some("worker2"));
        let rows = list_accounts(&h).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].is_default && rows[0].name == "worker2");

        // Delete last remaining default account (worker2) -> cleanly leaves 0 accounts!
        let r2 = remove_account(&h, "worker2", &[], NOW + 2000, &|_| Ok(())).unwrap();
        assert_eq!(r2.removed, "worker2");
        assert_eq!(r2.new_default, None);
        assert!(list_accounts(&h).unwrap().is_empty());

        // Adding a new account when empty auto-sets it as default!
        let added = add_account(&h, "fresh1", NOW + 3000).unwrap();
        assert!(added.is_default);
    }

    #[test]
    fn update_max_running_reset_forget_and_restore_backup() {
        let (d, h) = home("wa-ops");
        d.write("accounts/worker2.limits.json", "{}");
        d.write("accounts/worker2.auth-cache.json", "{}");

        // Edit max_running
        assert!(matches!(update_max_running(&h, "worker2", 0, NOW), Err(AdminError::InvalidValue(_))));
        update_max_running(&h, "worker2", 4, NOW).unwrap();
        assert_eq!(list_accounts(&h).unwrap()[0].max_running, Some(4));

        // Forget limits recycles only limit files, not auth folder or auth-cache.
        let calls = RefCell::new(Vec::new());
        let rec = |p: &Path| -> io::Result<()> {
            calls.borrow_mut().push(p.to_path_buf());
            Ok(())
        };
        let fr = forget_limits(&h, "worker2", &rec).unwrap();
        assert_eq!(fr.recycled.len(), 1);
        assert!(calls.borrow()[0].ends_with("worker2.limits.json"));

        // Reset auth recycles folder + side files while keeping account in config.
        calls.borrow_mut().clear();
        let rr = reset_account_auth(&h, "worker2", &[], &rec).unwrap();
        assert_eq!(rr.recycled.len(), 3);
        assert_eq!(list_accounts(&h).unwrap().len(), 2);

        // Restore backup returns max_running back to 10.
        let bks = list_backups(&h);
        assert!(!bks.is_empty());
        restore_backup(&h, &bks[0].name, NOW + 5000).unwrap();
        assert_eq!(list_accounts(&h).unwrap()[0].max_running, Some(10));
    }

    #[test]
    fn backup_names() {
        assert_eq!(backup_name(0, 1), "config-19700101-000000.json");
        assert_eq!(backup_name(1_800_000_000_000, 1), "config-20270115-080000.json");
        assert_eq!(backup_name(1_800_000_000_000, 3), "config-20270115-080000-3.json");
    }

    #[test]
    fn failed_backup_writes_nothing() {
        let (d, h) = home("wa-nobackup");
        d.write("config-backups", "not a folder");
        let before = fs::read(h.config_path()).unwrap();
        assert!(matches!(add_account(&h, "worker3", NOW), Err(AdminError::BackupFailed(..))));
        assert_eq!(fs::read(h.config_path()).unwrap(), before);
    }

    #[test]
    fn broken_config_is_not_written() {
        let (d, h) = home("wa-broken");
        d.write("config.json", "{\"accounts\": {\"worker2\": {}, \"ultra\": {}");
        let before = fs::read(h.config_path()).unwrap();
        assert!(matches!(add_account(&h, "worker3", NOW), Err(AdminError::ConfigBroken(..))));
        assert!(matches!(remove_account(&h, "ultra", &[], NOW, &no_recycle), Err(AdminError::ConfigBroken(..))));
        assert_eq!(fs::read(h.config_path()).unwrap(), before);
        assert_eq!(backups(&h), 0);
    }

    #[test]
    fn remove_refusals_keep_busy_and_unknown_guards() {
        let (_d, h) = home("wa-refuse");
        let before = fs::read(h.config_path()).unwrap();
        assert!(matches!(remove_account(&h, "nobody", &[], NOW, &no_recycle), Err(AdminError::NoSuchAccount(_))));
        assert!(matches!(remove_account(&h, "Ultra", &[], NOW, &no_recycle), Err(AdminError::NoSuchAccount(_))));
        assert!(matches!(remove_account(&h, "ultra", &["ultra".to_string()], NOW, &no_recycle), Err(AdminError::Busy(_))));
        assert_eq!(fs::read(h.config_path()).unwrap(), before);
        assert_eq!(backups(&h), 0);
    }

    #[test]
    fn remove_takes_out_one_entry_then_recycles_folder_and_side_files() {
        let (d, h) = home("wa-remove");
        fs::create_dir_all(h.accounts_dir().join("ultra").join("projects")).unwrap();
        d.write("accounts/ultra.limits.json", "{}");
        d.write("accounts/ultra.auth-cache.json", "{}");
        d.write("accounts/worker2.limits.json", "{}");
        d.write("accounts/ultra-extra.limits.json", "{}");
        let calls = RefCell::new(Vec::new());
        let rec = |p: &Path| -> io::Result<()> {
            calls.borrow_mut().push(p.to_path_buf());
            Ok(())
        };
        let r = remove_account(&h, "ultra", &["worker2".into()], NOW, &rec).unwrap();
        assert_eq!(r.removed, "ultra");
        assert!(Path::new(&r.backup).is_file());
        assert!(r.left.is_empty(), "{:?}", r.left);
        let acc = h.accounts_dir();
        let called = calls.into_inner();
        assert_eq!(called.len(), 3);
        assert!(called.iter().any(|p| p.ends_with("ultra") && p.is_dir()));
        assert!(called.contains(&acc.join("ultra.limits.json")));
        assert!(called.contains(&acc.join("ultra.auth-cache.json")));
        assert_eq!(r.recycled.len(), 3);

        let rows = list_accounts(&h).unwrap();
        assert_eq!(rows.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), vec!["worker2"]);
        let text = fs::read_to_string(h.config_path()).unwrap();
        assert!(text.find("claude_exe").unwrap() < text.find("accounts").unwrap());
        assert!(text.find("exa_search_exe").unwrap() < text.find("zz_unknown").unwrap());
        assert!(text.contains("\"a\": \"한글\""));
    }

    #[test]
    fn folder_outside_accounts_is_left() {
        let (d, h) = home("wa-outside");
        let outside = d.path().join("elsewhere").join("ultra");
        fs::create_dir_all(&outside).unwrap();
        let acc = h.accounts_dir().to_string_lossy().replace('\\', "/");
        let other = outside.to_string_lossy().replace('\\', "/");
        d.write(
            "config.json",
            &format!("{{\"accounts\": {{\"worker2\": {{\"config_dir\": \"{acc}/worker2\"}}, \"ultra\": {{\"config_dir\": \"{other}\"}}, \"rel\": {{\"config_dir\": \"accounts/rel\"}}}}}}"),
        );
        let r = remove_account(&h, "ultra", &[], NOW, &no_recycle).unwrap();
        assert_eq!(r.left, vec![format!("{other} — {OUTSIDE}")]);
        assert!(r.recycled.is_empty());
        assert!(outside.is_dir());
        fs::create_dir_all(h.accounts_dir().join("rel")).unwrap();
        let r = remove_account(&h, "rel", &[], NOW, &no_recycle).unwrap();
        assert_eq!(r.left, vec![format!("accounts/rel — {OUTSIDE}")]);
        d.write("config.json", &format!("{{\"accounts\": {{\"worker2\": {{\"config_dir\": \"{acc}/worker2\"}}, \"twin\": {{\"config_dir\": \"{acc}/worker2\"}}}}}}"));
        let r = remove_account(&h, "twin", &[], NOW, &no_recycle).unwrap();
        assert_eq!(r.left.len(), 1);
        assert!(h.accounts_dir().join("worker2").is_dir());
    }

    #[test]
    fn shared_folder_is_left() {
        let (d, h) = home("wa-shared");
        let acc = h.accounts_dir().to_string_lossy().replace('\\', "/");
        fs::create_dir_all(h.accounts_dir().join("ultra")).unwrap();
        d.write(
            "config.json",
            &format!("{{\"accounts\": {{\"worker2\": {{\"config_dir\": \"{acc}/worker2\"}}, \"ultra\": {{\"config_dir\": \"{acc}/ultra\"}}, \"copy\": {{\"config_dir\": \"{acc}/ULTRA/\"}}}}}}"),
        );
        let r = remove_account(&h, "ultra", &[], NOW, &no_recycle).unwrap();
        assert_eq!(r.left.len(), 1);
        assert!(r.left[0].contains("「copy」"), "{:?}", r.left);
    }

    #[test]
    fn recycle_failure_is_reported_not_fatal() {
        let (d, h) = home("wa-recfail");
        fs::create_dir_all(h.accounts_dir().join("ultra")).unwrap();
        d.write("accounts/ultra.limits.log", "x");
        let rec = |p: &Path| if p.is_dir() { Err(io::Error::other("사용 중")) } else { Ok(()) };
        let r = remove_account(&h, "ultra", &[], NOW, &rec).unwrap();
        assert_eq!(r.recycled, vec![h.accounts_dir().join("ultra.limits.log").display().to_string()]);
        assert_eq!(r.left.len(), 1);
        assert!(r.left[0].contains("휴지통으로 보내지 못함") && r.left[0].contains("사용 중"), "{:?}", r.left);
        assert_eq!(list_accounts(&h).unwrap().len(), 1);
    }

    #[test]
    fn missing_folder_is_nothing_to_send() {
        let (_d, h) = home("wa-nofolder");
        let r = remove_account(&h, "ultra", &[], NOW, &no_recycle).unwrap();
        assert!(r.recycled.is_empty() && r.left.is_empty());
    }

    #[test]
    fn login_command_shape() {
        let script = Path::new(r"C:\Users\o'neil\login.ps1");
        let (exe, args) = login_command(script, "worker3", false);
        assert!(exe.ends_with(r"System32\WindowsPowerShell\v1.0\powershell.exe"), "{}", exe.display());
        assert_eq!(&args[..5], ["-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-Command"]);
        assert_eq!(args.len(), 6);
        assert_eq!(args[5], "& 'C:\\Users\\o''neil\\login.ps1' 'worker3'; Write-Host ''; Write-Host ('[relay] 끝났어요 (exit ' + $LASTEXITCODE + ') - 이 창은 닫아도 돼요')");
        let (_, args) = login_command(script, "worker3", true);
        assert!(args[5].starts_with("& 'C:\\Users\\o''neil\\login.ps1' 'worker3' -Status; Write-Host"), "{}", args[5]);
    }

    #[test]
    fn command_line_quoting() {
        let p = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        let line = command_line(p, &["-NoExit".into(), "& 'C:\\a b\\x.ps1' 'w'".into(), String::new(), "say \"hi\"".into(), "C:\\dir with space\\".into()]);
        assert_eq!(line, "\"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoExit \"& 'C:\\a b\\x.ps1' 'w'\" \"\" \"say \\\"hi\\\"\" \"C:\\dir with space\\\\\"");
    }

    #[test]
    fn messages_are_korean_sentences() {
        let e = AdminError::DefaultAccount("worker2".into()).to_string();
        assert!(e.contains("기본 계정") && e.ends_with('.'));
        assert!(AdminError::Busy("ultra".into()).to_string().contains("바꿀 수 없어요"));
    }
}
