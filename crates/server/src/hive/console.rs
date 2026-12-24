//! Read-only Hive dashboard served at `/hive` (no build step, no external assets).

use axum::{
    http::{HeaderValue, header},
    response::{Html, IntoResponse, Response},
};

const PAGE: &str = include_str!("console.html");

pub async fn page() -> Response {
    let body = std::env::var("MUTEKI_HIVE_CONSOLE_HTML")
        .ok()
        .filter(|p| !p.trim().is_empty())
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_else(|| PAGE.to_owned());
    let mut response = Html(body).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
