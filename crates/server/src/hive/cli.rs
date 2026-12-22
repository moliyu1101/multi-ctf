//! `muteki-server hive-token ...` — issue / list / revoke Hive personal tokens without
//! opening the Web UI. Works on the same SQLite store the server uses (`<state_dir>/muteki.sqlite`).

use super::*;
use crate::AppState;
use crate::store::Store;
use anyhow::{Context, anyhow};
use std::path::PathBuf;

fn resolve_state_dir(explicit: Option<&str>) -> PathBuf {
    if let Some(dir) = explicit.map(str::trim).filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    if let Ok(raw) = std::env::var("MUTEKI_STATE_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    // Same discovery as the Web mode default: <install_root>/data/state or install.json.
    if let Ok(exe) = std::env::current_exe() {
        let install_root = exe
            .parent()
            .and_then(|p| p.parent())
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."));
        if let Ok(raw) = std::fs::read(install_root.join("install.json"))
            && let Ok(meta) = serde_json::from_slice::<serde_json::Value>(&raw)
            && let Some(native) = meta["native_state_root"].as_str().filter(|s| !s.is_empty())
        {
            return PathBuf::from(native);
        }
        let candidate = install_root.join("data/state");
        if candidate.join("muteki.sqlite").is_file() {
            return candidate;
        }
    }
    PathBuf::from(".state")
}

fn open_state(state_dir: &PathBuf) -> anyhow::Result<AppState> {
    std::fs::create_dir_all(state_dir).with_context(|| format!("create state dir {}", state_dir.display()))?;
    let canonical = state_dir.canonicalize().unwrap_or_else(|_| state_dir.clone());
    let store = Store::open(canonical.join("muteki.sqlite")).context("open local database")?;
    Ok(AppState::new(store))
}

fn usage() -> &'static str {
    "用法:
  muteki-server hive-token [--state-dir DIR] issue --owner <名字> [--label <备注>] [--perms publish,join,submit,read] [--expires-days <N>]
  muteki-server hive-token [--state-dir DIR] list
  muteki-server hive-token [--state-dir DIR] revoke <token_id>
  muteki-server hive-token [--state-dir DIR] show-admin

说明:
  issue 会打印一次明文 token（服务端只保存 SHA-256）。把同一个 token 配到某个队友的
  MCP 客户端里；一个 token 同一时刻绑定一个 worker（hive_join 后自动绑定）。
  admin 权限的 token 可以调用 /api/hive/v1/tokens 给队友签发/吊销 token。"
}

fn flag_value(args: &[String], name: &str) -> Option<String> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == name {
            return iter.next().cloned();
        }
        if let Some(rest) = arg.strip_prefix(&format!("{name}=")) {
            return Some(rest.to_owned());
        }
    }
    None
}

pub fn entry() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(2).collect();
    let state_dir_arg = flag_value(&args, "--state-dir");
    // Drop --state-dir and its value from positional parsing.
    let mut positional: Vec<String> = Vec::new();
    let mut skip_next = false;
    for arg in &args {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == "--state-dir" {
            skip_next = true;
            continue;
        }
        if arg.starts_with("--state-dir=") {
            continue;
        }
        positional.push(arg.clone());
    }
    let Some(command) = positional.first().cloned() else {
        println!("{}", usage());
        return Ok(());
    };
    let state_dir = resolve_state_dir(state_dir_arg.as_deref());
    let state = open_state(&state_dir)?;
    match command.as_str() {
        "issue" => {
            let owner = flag_value(&positional, "--owner")
                .ok_or_else(|| anyhow!("--owner is required, e.g. --owner tian"))?;
            let label = flag_value(&positional, "--label").unwrap_or_default();
            let perms: Vec<String> = flag_value(&positional, "--perms")
                .map(|raw| raw.split(',').map(|p| p.trim().to_owned()).filter(|p| !p.is_empty()).collect())
                .unwrap_or_default();
            let expires_days = flag_value(&positional, "--expires-days").and_then(|v| v.parse::<f64>().ok());
            let expires_at = expires_days.filter(|d| *d > 0.0).map(|d| now_secs() + d * 86_400.0);
            let (doc, plaintext) = tokens::issue(&state, &owner, &label, &perms, expires_at)
                .map_err(|e| anyhow!(e.message))?;
            println!("Hive token issued (shown once, store it now):\n");
            println!("  {plaintext}\n");
            println!("  id      : {}", doc["id"].as_str().unwrap_or(""));
            println!("  owner   : {}", doc["owner"].as_str().unwrap_or(""));
            println!("  perms   : {}", doc["perms"]);
            println!(
                "  expires : {}",
                doc["expires_at"]
                    .as_f64()
                    .map(|ts| format!("{} ({})", iso_time(ts), ts as i64))
                    .unwrap_or_else(|| "never".to_owned())
            );
            println!("\nstate dir: {}", state_dir.display());
        }
        "list" => {
            let docs = tokens::list(&state).map_err(|e| anyhow!(e.message))?;
            if docs.is_empty() {
                println!("(no Hive tokens yet)");
            }
            for doc in docs {
                println!(
                    "{:<14} owner={:<12} perms={:<28} revoked={:<5} expires={} worker={}",
                    doc["id"].as_str().unwrap_or(""),
                    doc["owner"].as_str().unwrap_or(""),
                    doc["perms"].to_string(),
                    doc["revoked"] == true,
                    doc["expires_at"].as_f64().map(|ts| (ts as i64).to_string()).unwrap_or_else(|| "never".to_owned()),
                    doc["worker_id"].as_str().unwrap_or("-"),
                );
            }
            println!("\nstate dir: {}", state_dir.display());
        }
        "revoke" => {
            let id = positional.get(1).cloned().ok_or_else(|| anyhow!("revoke needs a token id"))?;
            let revoked = tokens::revoke(&state, &id).map_err(|e| anyhow!(e.message))?;
            println!("{}", if revoked { format!("revoked {id}") } else { format!("token {id} not found") });
        }
        "show-admin" => {
            let path = tokens::admin_token_path(&state);
            match std::fs::read_to_string(&path) {
                Ok(raw) if !raw.trim().is_empty() => println!("{}\n\n(from {})", raw.trim(), path.display()),
                _ => println!(
                    "no admin token file at {} (set MUTEKI_HIVE_TOKEN or start the server once to bootstrap one)",
                    path.display()
                ),
            }
        }
        other => {
            println!("unknown command '{other}'\n\n{}", usage());
            std::process::exit(2);
        }
    }
    Ok(())
}

fn iso_time(ts: f64) -> String {
    chrono::DateTime::from_timestamp(ts as i64, 0)
        .map(|dt| dt.format("%Y-%m-%d %H:%M UTC").to_string())
        .unwrap_or_default()
}
