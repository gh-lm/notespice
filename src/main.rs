// Notespice - a self-hosted, database-less markdown notes app.
// Copyright (C) 2026 the Notespice authors.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License version 3, as
// published by the Free Software Foundation. It is distributed WITHOUT
// ANY WARRANTY; see the LICENSE file, or <https://www.gnu.org/licenses/>.

mod account;
mod auth;
mod handlers;
mod search;
mod signin;
mod store;

use auth::Auth;
use axum::http::{header, HeaderValue};
use axum::routing::{get, post};
use axum::Router;
use search::SearchIndex;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use store::Store;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::TraceLayer;

pub struct AppState {
    pub store: Store,
    pub search: SearchIndex,
    pub auth: Auth,
    pub secure_cookies: bool,
}

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

fn index_existing(store: &Store, search: &SearchIndex) -> anyhow::Result<()> {
    let notes = store.list()?;
    let mut loaded = Vec::with_capacity(notes.len());
    for meta in &notes {
        if let Ok(note) = store.read(&meta.title) {
            loaded.push((meta.title.clone(), note.content));
        }
    }
    search.rebuild(loaded.iter().map(|(t, c)| (t.as_str(), c.as_str())));
    tracing::info!("indexed {} existing note(s)", loaded.len());
    Ok(())
}

fn build_router(state: Arc<AppState>) -> Router {
    let api = Router::new()
        .route("/login", post(signin::login))
        .route("/login/code", post(signin::login_code))
        .route("/login/passkey/options", post(signin::passkey_options))
        .route("/login/passkey", post(signin::passkey_login))
        .route("/setup/begin", post(signin::setup_begin))
        .route("/setup/finish", post(signin::setup_finish))
        .route("/account", get(signin::account).post(signin::change))
        .route("/account/confirm", post(signin::confirm))
        .route("/logout", post(handlers::logout))
        .route("/session", get(handlers::session_status))
        .route(
            "/notes",
            get(handlers::list_notes).post(handlers::create_note),
        )
        .route(
            "/notes/:title",
            get(handlers::get_note)
                .put(handlers::update_note)
                .delete(handlers::delete_note),
        )
        .route("/notes/:title/pin", post(handlers::pin_note))
        .route("/search", get(handlers::search_notes))
        .route("/files", post(handlers::upload_file))
        .route("/files/:filename", get(handlers::get_file))
        .route("/export", get(handlers::export_notes))
        .route("/export-locked", post(handlers::export_notes_locked))
        .route("/import", post(handlers::import_notes));

    Router::new()
        .nest("/api", api)
        .fallback_service(ServeDir::new("static").append_index_html_on_directories(true))
        .layer(RequestBodyLimitLayer::new(25 * 1024 * 1024))
        .layer(SetResponseHeaderLayer::if_not_present(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
                 img-src 'self' https: data:; object-src 'none'; base-uri 'none'; \
                 frame-ancestors 'none'; form-action 'self'",
            ),
        ))
        .layer(SetResponseHeaderLayer::if_not_present(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(SetResponseHeaderLayer::if_not_present(
            header::X_FRAME_OPTIONS,
            HeaderValue::from_static("DENY"),
        ))
        .layer(SetResponseHeaderLayer::if_not_present(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache"),
        ))
        .layer(SetResponseHeaderLayer::if_not_present(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

/// `notespice reset-login`: removes the login account so set-up runs again.
/// Notes are not touched.
fn reset_login(data_dir: &std::path::Path) -> anyhow::Result<()> {
    let path = data_dir.join("account.json");
    match std::fs::remove_file(&path) {
        Ok(()) => println!("Login removed. Restart Notespice and finish set-up in the browser."),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => println!("There is no login to remove."),
        Err(e) => anyhow::bail!("could not remove {}: {e}", path.display()),
    }
    Ok(())
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let notes_dir = PathBuf::from(env_or("NOTES_DIR", "/notes"));
    let data_dir = PathBuf::from(env_or("NOTES_DATA_DIR", "/data"));
    if std::env::args().nth(1).as_deref() == Some("reset-login") {
        return reset_login(&data_dir);
    }
    let port: u16 = env_or("NOTES_PORT", "8080").parse()?;
    let secure_cookies = env_or("NOTES_INSECURE_COOKIES", "false") != "true";

    let store = Store::new(notes_dir, data_dir.clone())?;
    let search = SearchIndex::new();

    index_existing(&store, &search)?;

    let legacy_password = std::env::var("NOTES_PASSWORD").ok().filter(|p| !p.is_empty());
    let auth = Auth::new(data_dir, legacy_password.as_deref())?;
    if auth.setup_needed() {
        tracing::warn!(
            "set-up is not finished. Open Notespice in a browser and enter this set-up code: {}",
            auth.setup_code()
        );
    } else if legacy_password.is_some() {
        tracing::warn!("NOTES_PASSWORD is no longer used and can be removed from the settings");
    }

    let state = Arc::new(AppState {
        store,
        search,
        auth,
        secure_cookies,
    });

    if !secure_cookies {
        tracing::warn!(
            "NOTES_INSECURE_COOKIES=true, session cookies will be sent without the Secure flag. \
             Only use this for local testing over plain HTTP, never in production."
        );
    }

    let app = build_router(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!("listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;

    Ok(())
}
