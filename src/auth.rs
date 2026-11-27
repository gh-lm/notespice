//! Sign-in: one account with a password, an authenticator app code and passkeys.
//!
//! Sessions, half-finished sign-ins and passkey challenges are random tokens
//! held only in server memory, each with a short life. The browser gets an
//! HttpOnly, SameSite=Strict cookie that is just a lookup key. Failed attempts
//! of every kind count towards one limit per address.

use crate::account::{self, Account, Passkey};
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use rand::rngs::OsRng;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

pub const SESSION_COOKIE_NAME: &str = "notespice_session";
pub const PENDING_COOKIE_NAME: &str = "notespice_pending";
const SESSION_LIFETIME: Duration = Duration::from_secs(60 * 60 * 24 * 14);
pub const PENDING_LIFETIME: Duration = Duration::from_secs(5 * 60);
const SETUP_LIFETIME: Duration = Duration::from_secs(10 * 60);
const CONFIRM_LIFETIME: Duration = Duration::from_secs(10 * 60);
const MAX_LOGIN_ATTEMPTS: u32 = 8;
const LOGIN_ATTEMPT_WINDOW: Duration = Duration::from_secs(15 * 60);
const MAX_OPEN_TOKENS: usize = 64;
const MAX_OPEN_CHALLENGES: usize = 1000;
const MAX_CHALLENGES_PER_ADDRESS: usize = 5;
const MAX_TRACKED_ADDRESSES: usize = 10_000;
const MAX_NEW_SECRET_TRIES: u32 = 5;

pub type Outcome<T> = Result<T, String>;

struct Session {
    created: Instant,
    confirmed_until: Option<Instant>,
}

#[derive(PartialEq, Clone, Copy)]
enum ChallengeFor {
    SignIn,
    AddPasskey,
}

struct Draft {
    username: String,
    password_hash: String,
    origin: String,
}

/// An authenticator secret waiting for its first code, at set-up or on change.
struct NewSecret {
    secret: Vec<u8>,
    made: Instant,
    draft: Option<Draft>,
    owner: String,
    tries: u32,
}

pub struct NewSecretView {
    pub key: String,
    pub qr_svg: String,
    pub uri: String,
}

pub struct PasskeyRequest {
    pub challenge: String,
    pub rp_id: String,
    pub ids: Vec<String>,
    pub user_id: String,
    pub username: String,
}

pub struct PasskeyReply<'a> {
    pub id: &'a str,
    pub client_data_json: &'a str,
    pub authenticator_data: &'a str,
    pub signature: &'a str,
    pub public_key: &'a str,
    pub algorithm: i64,
    pub name: &'a str,
}

pub struct Summary {
    pub username: String,
    pub origin: String,
    pub passkeys: Vec<(String, String)>,
    pub recovery_left: usize,
}

pub struct Auth {
    account_path: PathBuf,
    account: RwLock<Option<Account>>,
    legacy_password_hash: Option<String>,
    setup_code: String,
    sessions: RwLock<HashMap<String, Session>>,
    pending: Mutex<HashMap<String, Instant>>,
    challenges: Mutex<HashMap<String, (Instant, ChallengeFor, String)>>,
    new_secret: Mutex<Option<NewSecret>>,
    login_attempts: RwLock<HashMap<String, (u32, Instant)>>,
}

fn token() -> String {
    account::b64(&account::random_bytes::<32>())
}

fn hash_password(password: &str) -> Outcome<String> {
    Argon2::default()
        .hash_password(password.as_bytes(), &SaltString::generate(&mut OsRng))
        .map(|h| h.to_string())
        .map_err(|_| "could not secure the password".to_string())
}

fn password_matches(hash: &str, password: &str) -> bool {
    PasswordHash::new(hash)
        .map(|h| Argon2::default().verify_password(password.as_bytes(), &h).is_ok())
        .unwrap_or(false)
}

/// Drops expired entries, then refuses to grow past the cap.
fn tidy<V>(map: &mut HashMap<String, V>, alive: impl Fn(&V) -> bool) -> Outcome<()> {
    map.retain(|_, v| alive(v));
    if map.len() >= MAX_OPEN_TOKENS {
        return Err("Too many logins in progress. Try again in a few minutes".into());
    }
    Ok(())
}

impl Auth {
    /// `legacy_password` is the old NOTES_PASSWORD setting, now only accepted as
    /// proof at set-up so an existing server can be moved over without its logs.
    pub fn new(data_dir: PathBuf, legacy_password: Option<&str>) -> anyhow::Result<Self> {
        let account_path = data_dir.join("account.json");
        let account = Account::load(&account_path)?;
        let legacy_password_hash = match legacy_password {
            Some(p) if account.is_none() => Some(hash_password(p).map_err(anyhow::Error::msg)?),
            _ => None,
        };
        let code = account::base32(&account::random_bytes::<10>());
        let setup_code = format!("{}-{}-{}-{}", &code[..4], &code[4..8], &code[8..12], &code[12..16]);
        Ok(Self {
            account_path,
            account: RwLock::new(account),
            legacy_password_hash,
            setup_code,
            sessions: RwLock::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            challenges: Mutex::new(HashMap::new()),
            new_secret: Mutex::new(None),
            login_attempts: RwLock::new(HashMap::new()),
        })
    }

    pub fn setup_needed(&self) -> bool {
        self.account.read().unwrap().is_none()
    }

    pub fn setup_code(&self) -> &str {
        &self.setup_code
    }

    pub fn has_passkeys(&self) -> bool {
        self.account.read().unwrap().as_ref().is_some_and(|a| !a.passkeys.is_empty())
    }


    pub fn is_locked_out(&self, client_key: &str) -> bool {
        let attempts = self.login_attempts.read().unwrap();
        attempts
            .get(client_key)
            .is_some_and(|(count, first)| first.elapsed() < LOGIN_ATTEMPT_WINDOW && *count >= MAX_LOGIN_ATTEMPTS)
    }

    fn fail<T>(&self, client_key: &str, message: &str) -> Outcome<T> {
        let mut attempts = self.login_attempts.write().unwrap();
        if attempts.len() >= MAX_TRACKED_ADDRESSES {
            attempts.retain(|_, (_, first)| first.elapsed() < LOGIN_ATTEMPT_WINDOW);
        }
        if let Some(entry) = attempts.get_mut(client_key) {
            if entry.1.elapsed() >= LOGIN_ATTEMPT_WINDOW {
                *entry = (0, Instant::now());
            }
            entry.0 += 1;
        } else if attempts.len() < MAX_TRACKED_ADDRESSES {
            attempts.insert(client_key.to_string(), (1, Instant::now()));
        }
        Err(message.to_string())
    }

    fn clear_attempts(&self, client_key: &str) {
        self.login_attempts.write().unwrap().remove(client_key);
    }


    fn create_session(&self) -> String {
        let t = token();
        let mut sessions = self.sessions.write().unwrap();
        sessions.retain(|_, s| s.created.elapsed() < SESSION_LIFETIME);
        sessions.insert(t.clone(), Session { created: Instant::now(), confirmed_until: None });
        t
    }

    pub fn validate_session(&self, token: &str) -> bool {
        let mut sessions = self.sessions.write().unwrap();
        match sessions.get(token) {
            Some(s) if s.created.elapsed() < SESSION_LIFETIME => true,
            Some(_) => {
                sessions.remove(token);
                false
            }
            None => false,
        }
    }

    pub fn logout(&self, token: &str) {
        self.sessions.write().unwrap().remove(token);
    }

    pub fn sign_out_others(&self, token: &str) {
        self.sessions.write().unwrap().retain(|t, _| t == token);
    }

    pub fn is_confirmed(&self, token: &str) -> bool {
        self.sessions
            .read()
            .unwrap()
            .get(token)
            .and_then(|s| s.confirmed_until)
            .is_some_and(|until| Instant::now() < until)
    }


    /// An authenticator code, or failing that a recovery code (used up on success).
    /// Saved before it counts, so a code used once stays used after a restart.
    fn code_ok(&self, account: &mut Account, code: &str, now_secs: u64) -> Outcome<bool> {
        let mut copy = account.clone();
        if let Some(step) = account::check_totp(&account.secret_bytes(), code, now_secs, account.last_step) {
            copy.last_step = step;
        } else if !copy.take_recovery_code(code) {
            return Ok(false);
        }
        copy.save(&self.account_path, false).map_err(|e| e.to_string())?;
        *account = copy;
        Ok(true)
    }


    pub fn check_password(&self, client_key: &str, username: &str, password: &str) -> Outcome<String> {
        let account = self.account.read().unwrap().clone();
        let Some(account) = account else {
            return Err("Set-up is not finished".into());
        };
        let name_ok = account::constant_time_eq(username.as_bytes(), account.username.as_bytes());
        let password_ok = password_matches(&account.password_hash, password);
        if !(name_ok && password_ok) {
            return self.fail(client_key, "Username or password is wrong");
        }
        let mut pending = self.pending.lock().unwrap();
        tidy(&mut pending, |made| made.elapsed() < PENDING_LIFETIME)?;
        let t = token();
        pending.insert(t.clone(), Instant::now());
        Ok(t)
    }

    pub fn finish_with_code(&self, client_key: &str, pending_token: &str, code: &str, now_secs: u64) -> Outcome<String> {
        let fresh = self.pending.lock().unwrap().get(pending_token).is_some_and(|m| m.elapsed() < PENDING_LIFETIME);
        if !fresh {
            return Err("Login took too long. Enter the password again".into());
        }
        let mut guard = self.account.write().unwrap();
        let account = guard.as_mut().ok_or("Set-up is not finished")?;
        if !self.code_ok(account, code, now_secs)? {
            return self.fail(client_key, "Code is wrong or already used");
        }
        self.pending.lock().unwrap().remove(pending_token);
        self.clear_attempts(client_key);
        Ok(self.create_session())
    }


    fn proof_ok(&self, proof: &str) -> bool {
        let wanted: String = self.setup_code.chars().filter(char::is_ascii_alphanumeric).collect();
        let given: String = proof.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_uppercase()).collect();
        account::constant_time_eq(wanted.as_bytes(), given.as_bytes())
            || self.legacy_password_hash.as_deref().is_some_and(|h| password_matches(h, proof))
    }

    /// Returns the secret to show and a token the same browser must bring to `setup_finish`.
    pub fn setup_begin(&self, client_key: &str, proof: &str, username: &str, password: &str, origin: &str) -> Outcome<(NewSecretView, String)> {
        if !self.setup_needed() {
            return Err("Set-up is already finished".into());
        }
        if !self.proof_ok(proof) {
            return self.fail(client_key, "Set-up code is wrong");
        }
        account::check_username(username).map_err(|e| e.to_string())?;
        account::check_new_password(password).map_err(|e| e.to_string())?;
        let origin = account::check_origin(origin).map_err(|e| e.to_string())?;
        let draft = Draft { username: username.to_string(), password_hash: hash_password(password)?, origin };
        let owner = token();
        Ok((self.start_new_secret(username, Some(draft), &owner)?, owner))
    }

    fn start_new_secret(&self, username: &str, draft: Option<Draft>, owner: &str) -> Outcome<NewSecretView> {
        let secret = account::random_bytes::<20>().to_vec();
        let uri = account::otpauth_uri(username, &secret);
        let view = NewSecretView { key: account::base32(&secret), qr_svg: account::qr_svg(&uri).map_err(|e| e.to_string())?, uri };
        *self.new_secret.lock().unwrap() = Some(NewSecret { secret, made: Instant::now(), draft, owner: owner.to_string(), tries: 0 });
        Ok(view)
    }

    /// Takes the waiting secret, with the step its code used, if the code proves the
    /// app has it. Only the browser that started the step may finish it, and a few
    /// wrong codes throw the secret away.
    fn take_new_secret(&self, client_key: &str, owner: &str, code: &str, now_secs: u64, for_setup: bool) -> Outcome<(NewSecret, u64)> {
        let mut slot = self.new_secret.lock().unwrap();
        let usable = slot.as_ref().is_some_and(|s| {
            s.made.elapsed() < SETUP_LIFETIME
                && s.draft.is_some() == for_setup
                && account::constant_time_eq(s.owner.as_bytes(), owner.as_bytes())
        });
        if !usable {
            return Err("This step took too long. Start again".into());
        }
        let waiting = slot.as_mut().unwrap();
        let Some(step) = account::check_totp(&waiting.secret, code, now_secs, 0) else {
            waiting.tries += 1;
            if waiting.tries >= MAX_NEW_SECRET_TRIES {
                *slot = None;
            }
            drop(slot);
            return self.fail(client_key, "Code is wrong. Check the time on the phone is right");
        };
        Ok((slot.take().unwrap(), step))
    }

    pub fn setup_finish(&self, client_key: &str, owner: &str, code: &str, now_secs: u64) -> Outcome<(String, Vec<String>)> {
        let mut guard = self.account.write().unwrap();
        if guard.is_some() {
            return Err("Set-up is already finished".into());
        }
        let (new, step) = self.take_new_secret(client_key, owner, code, now_secs, true)?;
        let draft = new.draft.expect("checked by take_new_secret");
        let codes = account::new_recovery_codes();
        let account = Account {
            username: draft.username,
            password_hash: draft.password_hash,
            totp_secret: account::b64(&new.secret),
            recovery: codes.iter().map(|c| account::hash_recovery_code(c)).collect(),
            passkeys: Vec::new(),
            origin: draft.origin,
            last_step: step,
        };
        account.save(&self.account_path, true).map_err(|e| e.to_string())?;
        *guard = Some(account);
        self.clear_attempts(client_key);
        Ok((self.create_session(), codes))
    }


    /// Capped per address as well as in total, so one visitor cannot use them all up.
    fn new_challenge(&self, kind: ChallengeFor, client_key: &str) -> Outcome<String> {
        let mut challenges = self.challenges.lock().unwrap();
        challenges.retain(|_, (made, _, _)| made.elapsed() < PENDING_LIFETIME);
        let mine = challenges.values().filter(|(_, _, who)| who == client_key).count();
        if challenges.len() >= MAX_OPEN_CHALLENGES || mine >= MAX_CHALLENGES_PER_ADDRESS {
            return Err("Too many passkey tries in progress. Try again in a few minutes".into());
        }
        let c = token();
        challenges.insert(c.clone(), (Instant::now(), kind, client_key.to_string()));
        Ok(c)
    }

    fn use_challenge(&self, challenge: &str, kind: ChallengeFor) -> bool {
        let taken = self.challenges.lock().unwrap().remove(challenge);
        taken.is_some_and(|(made, k, _)| k == kind && made.elapsed() < PENDING_LIFETIME)
    }

    /// For logging in, only the challenge, host and passkey ids go out; the
    /// username and user handle are given only to a logged-in session adding a key.
    pub fn passkey_request(&self, for_adding: bool, client_key: &str) -> Outcome<PasskeyRequest> {
        let guard = self.account.read().unwrap();
        let account = guard.as_ref().ok_or("Set-up is not finished")?;
        if !for_adding && account.passkeys.is_empty() {
            return Err("No passkey is set up yet".into());
        }
        let kind = if for_adding { ChallengeFor::AddPasskey } else { ChallengeFor::SignIn };
        Ok(PasskeyRequest {
            challenge: self.new_challenge(kind, client_key)?,
            rp_id: account::rp_id(&account.origin).to_string(),
            ids: account.passkeys.iter().map(|p| p.id.clone()).collect(),
            user_id: if for_adding { account::user_handle(&account.username) } else { String::new() },
            username: if for_adding { account.username.clone() } else { String::new() },
        })
    }

    /// Not counted towards the lock-out: a passkey cannot be guessed, and this way
    /// a stranger failing passwords from a shared address cannot lock the owner out.
    pub fn passkey_sign_in(&self, reply: &PasskeyReply) -> Outcome<String> {
        self.check_assertion(reply)?;
        Ok(self.create_session())
    }

    fn check_assertion(&self, reply: &PasskeyReply) -> Outcome<()> {
        let decode = |field, what| account::decode_b64(field, what).map_err(|e| e.to_string());
        let client_data = decode(reply.client_data_json, "passkey reply")?;
        let auth_data = decode(reply.authenticator_data, "passkey reply")?;
        let signature = decode(reply.signature, "passkey signature")?;
        let mut guard = self.account.write().unwrap();
        let account = guard.as_mut().ok_or("Set-up is not finished")?;
        let origin = account.origin.clone();
        let challenge = account::check_client_data(&client_data, "webauthn.get", &origin).map_err(|e| e.to_string())?;
        if !self.use_challenge(&challenge, ChallengeFor::SignIn) {
            return Err("Passkey login took too long. Try again".into());
        }
        let count = account::check_authenticator_data(&auth_data, &origin).map_err(|e| e.to_string())?;
        let id = account::b64(&decode(reply.id, "passkey id")?);
        let key = account.passkeys.iter_mut().find(|p| p.id == id).ok_or("This passkey is not set up here")?;
        let spki = account::decode_b64(&key.public_key, "stored passkey").map_err(|e| e.to_string())?;
        account::verify_signature(&spki, &auth_data, &client_data, &signature).map_err(|e| e.to_string())?;
        if (count != 0 || key.sign_count != 0) && count <= key.sign_count {
            return Err("This passkey looks copied. Remove it under Login settings".into());
        }
        if count != key.sign_count {
            key.sign_count = count;
            account.save(&self.account_path, false).map_err(|e| e.to_string())?;
        }
        Ok(())
    }


    pub fn confirm(&self, client_key: &str, session: &str, password: &str, code: &str, now_secs: u64) -> Outcome<()> {
        let mut guard = self.account.write().unwrap();
        let account = guard.as_mut().ok_or("Set-up is not finished")?;
        if !password_matches(&account.password_hash, password) || !self.code_ok(account, code, now_secs)? {
            return self.fail(client_key, "Password or code is wrong");
        }
        self.clear_attempts(client_key);
        if let Some(s) = self.sessions.write().unwrap().get_mut(session) {
            s.confirmed_until = Some(Instant::now() + CONFIRM_LIFETIME);
        }
        Ok(())
    }

    fn change<T>(&self, session: &str, edit: impl FnOnce(&mut Account) -> Outcome<T>) -> Outcome<T> {
        if !self.is_confirmed(session) {
            return Err("Confirm with the password and a code first".into());
        }
        let mut guard = self.account.write().unwrap();
        let account = guard.as_mut().ok_or("Set-up is not finished")?;
        let mut copy = account.clone();
        let out = edit(&mut copy)?;
        copy.save(&self.account_path, false).map_err(|e| e.to_string())?;
        *account = copy;
        Ok(out)
    }

    pub fn summary(&self) -> Option<Summary> {
        let guard = self.account.read().unwrap();
        let a = guard.as_ref()?;
        Some(Summary {
            username: a.username.clone(),
            origin: a.origin.clone(),
            passkeys: a.passkeys.iter().map(|p| (p.id.clone(), p.name.clone())).collect(),
            recovery_left: a.recovery.len(),
        })
    }

    pub fn change_password(&self, session: &str, new_password: &str) -> Outcome<()> {
        account::check_new_password(new_password).map_err(|e| e.to_string())?;
        let hash = hash_password(new_password)?;
        self.change(session, |a| {
            a.password_hash = hash;
            Ok(())
        })?;
        self.sign_out_others(session);
        Ok(())
    }

    pub fn renew_recovery_codes(&self, session: &str) -> Outcome<Vec<String>> {
        let codes = account::new_recovery_codes();
        self.change(session, |a| {
            a.recovery = codes.iter().map(|c| account::hash_recovery_code(c)).collect();
            Ok(())
        })?;
        Ok(codes)
    }

    pub fn set_origin(&self, session: &str, origin: &str) -> Outcome<String> {
        let origin = account::check_origin(origin).map_err(|e| e.to_string())?;
        self.change(session, |a| {
            a.origin = origin.clone();
            Ok(origin.clone())
        })
    }

    pub fn authenticator_begin(&self, session: &str) -> Outcome<NewSecretView> {
        let username = self.change(session, |a| Ok(a.username.clone()))?;
        self.start_new_secret(&username, None, session)
    }

    pub fn authenticator_finish(&self, client_key: &str, session: &str, code: &str, now_secs: u64) -> Outcome<()> {
        if !self.is_confirmed(session) {
            return Err("Confirm with the password and a code first".into());
        }
        let (new, step) = self.take_new_secret(client_key, session, code, now_secs, false)?;
        self.change(session, |a| {
            a.totp_secret = account::b64(&new.secret);
            a.last_step = step;
            Ok(())
        })
    }

    pub fn add_passkey(&self, session: &str, reply: &PasskeyReply) -> Outcome<()> {
        let name = account::check_passkey_name(reply.name).map_err(|e| e.to_string())?;
        let decode = |field, what| account::decode_b64(field, what).map_err(|e| e.to_string());
        let id = decode(reply.id, "passkey id")?;
        let spki = decode(reply.public_key, "passkey key")?;
        let client_data = decode(reply.client_data_json, "passkey reply")?;
        let auth_data = decode(reply.authenticator_data, "passkey reply")?;
        account::check_public_key(&spki, reply.algorithm).map_err(|e| e.to_string())?;
        if id.is_empty() {
            return Err("Passkey id is missing".into());
        }
        self.change(session, |a| {
            let challenge = account::check_client_data(&client_data, "webauthn.create", &a.origin).map_err(|e| e.to_string())?;
            if !self.use_challenge(&challenge, ChallengeFor::AddPasskey) {
                return Err("Adding the passkey took too long. Try again".into());
            }
            let sign_count = account::check_authenticator_data(&auth_data, &a.origin).map_err(|e| e.to_string())?;
            let id = account::b64(&id);
            if a.passkeys.iter().any(|p| p.id == id) {
                return Err("This passkey is already set up".into());
            }
            if a.passkeys.len() >= account::MAX_PASSKEYS {
                return Err(format!("At most {} passkeys can be set up", account::MAX_PASSKEYS));
            }
            a.passkeys.push(Passkey { id, name, public_key: account::b64(&spki), sign_count });
            Ok(())
        })
    }

    pub fn remove_passkey(&self, session: &str, id: &str) -> Outcome<()> {
        self.change(session, |a| {
            let before = a.passkeys.len();
            a.passkeys.retain(|p| p.id != id);
            if a.passkeys.len() == before {
                return Err("That passkey is not set up".into());
            }
            Ok(())
        })
    }
}

fn cookie(name: &str, value: &str, max_age: u64, secure: bool) -> String {
    let secure_flag = if secure { "; Secure" } else { "" };
    format!("{name}={value}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age}{secure_flag}")
}

pub fn build_session_cookie(token: &str, secure: bool) -> String {
    cookie(SESSION_COOKIE_NAME, token, SESSION_LIFETIME.as_secs(), secure)
}

pub fn build_logout_cookie(secure: bool) -> String {
    cookie(SESSION_COOKIE_NAME, "", 0, secure)
}

pub fn build_pending_cookie(token: &str, secure: bool) -> String {
    cookie(PENDING_COOKIE_NAME, token, PENDING_LIFETIME.as_secs(), secure)
}

pub fn build_pending_clear_cookie(secure: bool) -> String {
    cookie(PENDING_COOKIE_NAME, "", 0, secure)
}

pub fn extract_cookie(cookie_header: Option<&str>, name: &str) -> Option<String> {
    let prefix = format!("{name}=");
    cookie_header?
        .split(';')
        .filter_map(|part| part.trim().strip_prefix(&prefix))
        .find(|v| !v.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Signer;
    use p256::ecdsa::{Signature, SigningKey};
    use p256::pkcs8::EncodePublicKey;
    use sha2::{Digest, Sha256};

    const ORIGIN: &str = "https://notes.example.com";
    const PASSWORD: &str = "correct horse battery";
    const NOW: u64 = 1_800_000_000;
    const IP: &str = "192.0.2.1";

    struct Fixture {
        auth: Auth,
        dir: PathBuf,
        secret: Vec<u8>,
        recovery: Vec<String>,
        session: String,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn code_at(secret: &[u8], secs: u64) -> String {
        format!("{:06}", account::totp(secret, secs / account::TOTP_STEP_SECS))
    }

    fn set_up() -> Fixture {
        let dir = std::env::temp_dir().join(format!("notespice-auth-{}", account::b64(&account::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = Auth::new(dir.clone(), Some("old env password")).unwrap();
        assert!(auth.setup_begin(IP, "wrong", "john", PASSWORD, ORIGIN).is_err());
        let code = auth.setup_code().to_lowercase();
        let (_, owner) = auth.setup_begin(IP, &code, "john", PASSWORD, ORIGIN).unwrap();
        let secret = auth.new_secret.lock().unwrap().as_ref().unwrap().secret.clone();
        assert!(auth.setup_finish(IP, "someone else", &code_at(&secret, NOW), NOW).is_err(), "finished by another browser");
        let (session, recovery) = auth.setup_finish(IP, &owner, &code_at(&secret, NOW), NOW).unwrap();
        Fixture { auth, dir, secret, recovery, session }
    }

    #[test]
    fn old_password_is_accepted_as_set_up_proof_only_before_set_up() {
        let f = set_up();
        assert!(f.auth.setup_begin(IP, "old env password", "john", PASSWORD, ORIGIN).is_err());
        let again = Auth::new(f.dir.clone(), Some("old env password")).unwrap();
        assert!(!again.setup_needed());
        assert!(again.legacy_password_hash.is_none());
    }

    #[test]
    fn password_then_code_signs_in_and_a_code_works_once() {
        let f = set_up();
        assert!(f.auth.check_password(IP, "john", "wrong password").is_err());
        assert!(f.auth.check_password(IP, "johnny", PASSWORD).is_err());
        let pending = f.auth.check_password(IP, "john", PASSWORD).unwrap();
        assert!(f.auth.finish_with_code(IP, "not-a-token", &code_at(&f.secret, NOW + 30), NOW + 30).is_err());
        assert!(f.auth.finish_with_code(IP, &pending, &code_at(&f.secret, NOW), NOW).is_err(), "set-up code reused");
        let session = f.auth.finish_with_code(IP, &pending, &code_at(&f.secret, NOW + 30), NOW + 30).unwrap();
        assert!(f.auth.validate_session(&session));
        assert!(f.auth.finish_with_code(IP, &pending, &code_at(&f.secret, NOW + 60), NOW + 60).is_err(), "pending reused");
    }

    #[test]
    fn recovery_code_signs_in_once_and_is_saved_as_used() {
        let f = set_up();
        let pending = f.auth.check_password(IP, "john", PASSWORD).unwrap();
        f.auth.finish_with_code(IP, &pending, &f.recovery[0], NOW + 300).unwrap();
        let pending = f.auth.check_password(IP, "john", PASSWORD).unwrap();
        assert!(f.auth.finish_with_code(IP, &pending, &f.recovery[0], NOW + 300).is_err());
        let reloaded = Auth::new(f.dir.clone(), None).unwrap();
        assert_eq!(reloaded.summary().unwrap().recovery_left, account::RECOVERY_CODE_COUNT - 1);
    }

    #[test]
    fn failures_lock_the_address_out() {
        let f = set_up();
        for _ in 0..MAX_LOGIN_ATTEMPTS {
            let _ = f.auth.check_password("198.51.100.7", "john", "nope");
        }
        assert!(f.auth.is_locked_out("198.51.100.7"));
        assert!(!f.auth.is_locked_out(IP));
    }

    #[test]
    fn settings_need_a_confirm_first() {
        let f = set_up();
        assert!(f.auth.change_password(&f.session, "a brand new password").is_err());
        assert!(f.auth.confirm(IP, &f.session, "wrong password", &code_at(&f.secret, NOW + 30), NOW + 30).is_err());
        f.auth.confirm(IP, &f.session, PASSWORD, &code_at(&f.secret, NOW + 30), NOW + 30).unwrap();
        let other = f.auth.create_session();
        f.auth.change_password(&f.session, "a brand new password").unwrap();
        assert!(!f.auth.validate_session(&other), "other sessions stay signed in");
        assert!(f.auth.validate_session(&f.session));
        assert!(f.auth.check_password(IP, "john", "a brand new password").is_ok());
    }

    fn client_data(kind: &str, challenge: &str) -> String {
        account::b64(format!(r#"{{"type":"{kind}","challenge":"{challenge}","origin":"{ORIGIN}"}}"#).as_bytes())
    }

    fn auth_data(count: u32) -> Vec<u8> {
        let mut data = Sha256::digest(b"notes.example.com").to_vec();
        data.push(0x05);
        data.extend_from_slice(&count.to_be_bytes());
        data
    }

    fn add_key(f: &Fixture, key: &SigningKey) {
        f.auth.confirm(IP, &f.session, PASSWORD, &code_at(&f.secret, NOW + 30), NOW + 30).unwrap();
        let req = f.auth.passkey_request(true, IP).unwrap();
        let spki = key.verifying_key().to_public_key_der().unwrap();
        let body = PasskeyBodyOwned {
            id: account::b64(b"key-one"),
            client_data_json: client_data("webauthn.create", &req.challenge),
            authenticator_data: account::b64(&auth_data(1)),
            signature: String::new(),
            public_key: account::b64(spki.as_bytes()),
            algorithm: -7,
            name: "Phone".into(),
        };
        f.auth.add_passkey(&f.session, &body.view()).unwrap();
        assert!(f.auth.add_passkey(&f.session, &body.view()).is_err(), "challenge reused");
    }

    struct PasskeyBodyOwned {
        id: String,
        client_data_json: String,
        authenticator_data: String,
        signature: String,
        public_key: String,
        algorithm: i64,
        name: String,
    }

    impl PasskeyBodyOwned {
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

    fn sign_in_body(key: &SigningKey, challenge: &str, count: u32) -> PasskeyBodyOwned {
        let client = client_data("webauthn.get", challenge);
        let data = auth_data(count);
        let mut signed = data.clone();
        signed.extend_from_slice(&Sha256::digest(account::decode_b64(&client, "x").unwrap()));
        let sig: Signature = key.sign(&signed);
        PasskeyBodyOwned {
            id: account::b64(b"key-one"),
            client_data_json: client,
            authenticator_data: account::b64(&data),
            signature: account::b64(sig.to_der().as_bytes()),
            public_key: String::new(),
            algorithm: 0,
            name: String::new(),
        }
    }

    #[test]
    fn passkey_signs_in_and_refuses_replays() {
        let f = set_up();
        assert!(f.auth.passkey_request(false, IP).is_err(), "no passkey yet");
        let key = SigningKey::from_slice(&[9u8; 32]).unwrap();
        add_key(&f, &key);
        assert!(f.auth.has_passkeys());
        let req = f.auth.passkey_request(false, IP).unwrap();
        assert_eq!(req.rp_id, "notes.example.com");
        assert!(req.username.is_empty() && req.user_id.is_empty(), "login request names the user");
        let body = sign_in_body(&key, &req.challenge, 2);
        assert!(f.auth.passkey_sign_in(&body.view()).is_ok());
        assert!(f.auth.passkey_sign_in(&body.view()).is_err(), "challenge reused");
        let req = f.auth.passkey_request(false, IP).unwrap();
        assert!(f.auth.passkey_sign_in(&sign_in_body(&key, &req.challenge, 2).view()).is_err(), "counter not raised");
        let other = SigningKey::from_slice(&[3u8; 32]).unwrap();
        let req = f.auth.passkey_request(false, IP).unwrap();
        assert!(f.auth.passkey_sign_in(&sign_in_body(&other, &req.challenge, 5).view()).is_err(), "wrong key");
        assert!(!f.auth.is_locked_out(IP), "passkey failures lock the owner out");
    }

    #[test]
    fn passkey_can_be_removed() {
        let f = set_up();
        let key = SigningKey::from_slice(&[9u8; 32]).unwrap();
        add_key(&f, &key);
        let id = f.auth.summary().unwrap().passkeys[0].0.clone();
        f.auth.remove_passkey(&f.session, &id).unwrap();
        assert!(!f.auth.has_passkeys());
        assert!(f.auth.remove_passkey(&f.session, &id).is_err());
    }

    #[test]
    fn authenticator_can_be_replaced() {
        let f = set_up();
        f.auth.confirm(IP, &f.session, PASSWORD, &code_at(&f.secret, NOW + 30), NOW + 30).unwrap();
        f.auth.authenticator_begin(&f.session).unwrap();
        let new = f.auth.new_secret.lock().unwrap().as_ref().unwrap().secret.clone();
        assert!(f.auth.authenticator_finish(IP, &f.session, &code_at(&f.secret, NOW + 60), NOW + 60).is_err());
        f.auth.authenticator_finish(IP, &f.session, &code_at(&new, NOW + 90), NOW + 90).unwrap();
        let pending = f.auth.check_password(IP, "john", PASSWORD).unwrap();
        assert!(f.auth.finish_with_code(IP, &pending, &code_at(&new, NOW + 120), NOW + 120).is_ok());
    }

    #[test]
    fn a_used_code_stays_used_after_a_restart() {
        let f = set_up();
        let pending = f.auth.check_password(IP, "john", PASSWORD).unwrap();
        f.auth.finish_with_code(IP, &pending, &code_at(&f.secret, NOW + 30), NOW + 30).unwrap();
        let restarted = Auth::new(f.dir.clone(), None).unwrap();
        let pending = restarted.check_password(IP, "john", PASSWORD).unwrap();
        assert!(restarted.finish_with_code(IP, &pending, &code_at(&f.secret, NOW + 30), NOW + 30).is_err());
    }

    #[test]
    fn wrong_set_up_codes_throw_the_secret_away() {
        let dir = std::env::temp_dir().join(format!("notespice-auth-{}", account::b64(&account::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = Auth::new(dir.clone(), None).unwrap();
        let (_, owner) = auth.setup_begin(IP, auth.setup_code(), "john", PASSWORD, ORIGIN).unwrap();
        let secret = auth.new_secret.lock().unwrap().as_ref().unwrap().secret.clone();
        let right = code_at(&secret, NOW);
        let wrong = if right == "111111" { "222222" } else { "111111" };
        for _ in 0..MAX_NEW_SECRET_TRIES {
            assert!(auth.setup_finish("198.51.100.9", &owner, wrong, NOW).is_err());
        }
        assert!(auth.setup_finish(IP, &owner, &right, NOW).is_err(), "secret kept after many wrong codes");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn one_address_cannot_use_up_every_challenge() {
        let f = set_up();
        let key = SigningKey::from_slice(&[9u8; 32]).unwrap();
        add_key(&f, &key);
        for _ in 0..MAX_CHALLENGES_PER_ADDRESS {
            f.auth.passkey_request(false, "203.0.113.5").unwrap();
        }
        assert!(f.auth.passkey_request(false, "203.0.113.5").is_err());
        assert!(f.auth.passkey_request(false, IP).is_ok());
    }
}
