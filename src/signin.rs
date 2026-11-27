//! Sign-in, first set-up and sign-in settings endpoints.

use crate::auth::{self, NewSecretView, Outcome, PasskeyReply, PasskeyRequest};
use crate::handlers::{cookie_from_headers, err, require_auth, session_token_from_headers};
use crate::AppState;
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

type St = State<Arc<AppState>>;
type Peer = ConnectInfo<SocketAddr>;

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn reply(outcome: Outcome<Value>) -> Response {
    match outcome {
        Ok(body) => Json(body).into_response(),
        Err(message) => err(StatusCode::BAD_REQUEST, message),
    }
}

fn with_cookies(body: Value, cookies: &[String]) -> Response {
    let mut resp = Json(body).into_response();
    for c in cookies {
        if let Ok(v) = c.parse() {
            resp.headers_mut().append(header::SET_COOKIE, v);
        }
    }
    resp
}

fn signed_in(state: &AppState, session: String, mut body: Value) -> Response {
    body["ok"] = json!(true);
    let secure = state.secure_cookies;
    with_cookies(body, &[auth::build_session_cookie(&session, secure), auth::build_pending_clear_cookie(secure)])
}

/// The address failures are counted against. IPv6 counts by its /64 network,
/// since one machine is usually handed a whole /64.
fn address_key(peer: &SocketAddr) -> String {
    match peer.ip() {
        IpAddr::V6(v6) if v6.to_ipv4_mapped().is_none() => {
            let s = v6.segments();
            format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
        }
        ip => ip.to_canonical().to_string(),
    }
}

/// Every login step refuses work once an address has failed too often.
#[allow(clippy::result_large_err)]
fn gate(state: &AppState, peer: &SocketAddr) -> Result<String, Response> {
    let key = address_key(peer);
    if state.auth.is_locked_out(&key) {
        return Err(err(StatusCode::TOO_MANY_REQUESTS, "Too many failed attempts. Try again in 15 minutes"));
    }
    Ok(key)
}

/// The signed-in session, for the settings endpoints.
#[allow(clippy::result_large_err)]
fn session(state: &AppState, headers: &HeaderMap) -> Result<String, Response> {
    require_auth(state, headers)?;
    session_token_from_headers(headers).ok_or_else(|| err(StatusCode::UNAUTHORIZED, "not logged in"))
}

fn secret_json(view: NewSecretView) -> Value {
    let qr = format!("data:image/svg+xml;base64,{}", base64::Engine::encode(&base64::engine::general_purpose::STANDARD, view.qr_svg));
    json!({ "key": view.key, "qr": qr, "uri": view.uri })
}

fn request_json(r: PasskeyRequest) -> Value {
    json!({ "challenge": r.challenge, "rp_id": r.rp_id, "ids": r.ids, "user_id": r.user_id, "username": r.username })
}


#[derive(Deserialize)]
pub struct PasswordBody {
    username: String,
    password: String,
}

pub async fn login(State(state): St, ConnectInfo(peer): Peer, Json(body): Json<PasswordBody>) -> Response {
    let key = match gate(&state, &peer) {
        Ok(k) => k,
        Err(r) => return r,
    };
    match state.auth.check_password(&key, &body.username, &body.password) {
        Ok(pending) => with_cookies(json!({ "code_needed": true }), &[auth::build_pending_cookie(&pending, state.secure_cookies)]),
        Err(message) => err(StatusCode::UNAUTHORIZED, message),
    }
}

#[derive(Deserialize)]
pub struct CodeBody {
    code: String,
}

pub async fn login_code(State(state): St, ConnectInfo(peer): Peer, headers: HeaderMap, Json(body): Json<CodeBody>) -> Response {
    let key = match gate(&state, &peer) {
        Ok(k) => k,
        Err(r) => return r,
    };
    let pending = cookie_from_headers(&headers, auth::PENDING_COOKIE_NAME).unwrap_or_default();
    match state.auth.finish_with_code(&key, &pending, &body.code, now_secs()) {
        Ok(session) => signed_in(&state, session, json!({})),
        Err(message) => err(StatusCode::UNAUTHORIZED, message),
    }
}

pub async fn passkey_options(State(state): St, ConnectInfo(peer): Peer) -> Response {
    reply(state.auth.passkey_request(false, &address_key(&peer)).map(request_json))
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct PasskeyBody {
    id: String,
    client_data_json: String,
    authenticator_data: String,
    signature: String,
    public_key: String,
    algorithm: i64,
    name: String,
}

impl PasskeyBody {
    fn view(&self) -> PasskeyReply<'_> {
        PasskeyReply {
            id: &self.id,
            client_data_json: &self.client_data_json,
            authenticator_data: &self.authenticator_data,
            signature: &self.signature,
            public_key: &self.public_key,
            algorithm: self.algorithm,
            name: &self.name,
        }
    }
}

pub async fn passkey_login(State(state): St, Json(body): Json<PasskeyBody>) -> Response {
    match state.auth.passkey_sign_in(&body.view()) {
        Ok(session) => signed_in(&state, session, json!({})),
        Err(message) => err(StatusCode::UNAUTHORIZED, message),
    }
}


#[derive(Deserialize)]
pub struct SetupBody {
    proof: String,
    username: String,
    password: String,
    origin: String,
}

pub async fn setup_begin(State(state): St, ConnectInfo(peer): Peer, Json(b): Json<SetupBody>) -> Response {
    let key = match gate(&state, &peer) {
        Ok(k) => k,
        Err(r) => return r,
    };
    match state.auth.setup_begin(&key, &b.proof, &b.username, &b.password, &b.origin) {
        Ok((view, owner)) => with_cookies(secret_json(view), &[auth::build_pending_cookie(&owner, state.secure_cookies)]),
        Err(message) => err(StatusCode::BAD_REQUEST, message),
    }
}

pub async fn setup_finish(State(state): St, ConnectInfo(peer): Peer, headers: HeaderMap, Json(body): Json<CodeBody>) -> Response {
    let key = match gate(&state, &peer) {
        Ok(k) => k,
        Err(r) => return r,
    };
    let owner = cookie_from_headers(&headers, auth::PENDING_COOKIE_NAME).unwrap_or_default();
    match state.auth.setup_finish(&key, &owner, &body.code, now_secs()) {
        Ok((session, codes)) => signed_in(&state, session, json!({ "recovery_codes": codes })),
        Err(message) => err(StatusCode::BAD_REQUEST, message),
    }
}


pub async fn account(State(state): St, headers: HeaderMap) -> Response {
    let session = match session(&state, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let Some(s) = state.auth.summary() else {
        return err(StatusCode::CONFLICT, "Set-up is not finished");
    };
    let passkeys: Vec<Value> = s.passkeys.into_iter().map(|(id, name)| json!({ "id": id, "name": name })).collect();
    Json(json!({
        "username": s.username,
        "origin": s.origin,
        "passkeys": passkeys,
        "recovery_left": s.recovery_left,
        "confirmed": state.auth.is_confirmed(&session),
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct ConfirmBody {
    password: String,
    code: String,
}

pub async fn confirm(State(state): St, ConnectInfo(peer): Peer, headers: HeaderMap, Json(b): Json<ConfirmBody>) -> Response {
    let key = match gate(&state, &peer) {
        Ok(k) => k,
        Err(r) => return r,
    };
    let session = match session(&state, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    reply(state.auth.confirm(&key, &session, &b.password, &b.code, now_secs()).map(|()| json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct ChangeBody {
    action: String,
    value: String,
    code: String,
    passkey: Option<PasskeyBody>,
}

/// One endpoint for every settings change; each needs a confirm from the last ten minutes.
pub async fn change(State(state): St, ConnectInfo(peer): Peer, headers: HeaderMap, Json(b): Json<ChangeBody>) -> Response {
    let session = match session(&state, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let auth = &state.auth;
    let done = |r: Outcome<()>| r.map(|()| json!({ "ok": true }));
    let outcome = match b.action.as_str() {
        "password" => done(auth.change_password(&session, &b.value)),
        "recovery_codes" => auth.renew_recovery_codes(&session).map(|codes| json!({ "recovery_codes": codes })),
        "site_address" => auth.set_origin(&session, &b.value).map(|origin| json!({ "origin": origin })),
        "authenticator_begin" => auth.authenticator_begin(&session).map(secret_json),
        "authenticator_finish" => match gate(&state, &peer) {
            Ok(key) => done(auth.authenticator_finish(&key, &session, &b.code, now_secs())),
            Err(r) => return r,
        },
        "passkey_options" if auth.is_confirmed(&session) => auth.passkey_request(true, &address_key(&peer)).map(request_json),
        "passkey_options" => Err("Confirm with the password and a code first".into()),
        "passkey_add" => done(auth.add_passkey(&session, &b.passkey.unwrap_or_default().view())),
        "passkey_remove" => done(auth.remove_passkey(&session, &b.value)),
        "sign_out_others" => {
            auth.sign_out_others(&session);
            Ok(json!({ "ok": true }))
        }
        _ => Err("unknown change".into()),
    };
    reply(outcome)
}

#[cfg(test)]
mod tests {
    use super::address_key;

    #[test]
    fn ipv6_counts_by_its_network() {
        let a = "[2001:db8:1:2:aaaa::1]:443".parse().unwrap();
        let b = "[2001:db8:1:2:bbbb::9]:443".parse().unwrap();
        let other = "[2001:db8:1:3::1]:443".parse().unwrap();
        assert_eq!(address_key(&a), address_key(&b));
        assert_ne!(address_key(&a), address_key(&other));
        assert_eq!(address_key(&"192.0.2.1:80".parse().unwrap()), "192.0.2.1");
        assert_eq!(address_key(&"[::ffff:192.0.2.1]:80".parse().unwrap()), "192.0.2.1");
    }
}
