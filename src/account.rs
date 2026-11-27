//! The sign-in account kept on disk, and the checks for its codes and passkeys.

use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use p256::ecdsa::signature::Verifier;
use p256::ecdsa::{Signature, VerifyingKey};
use p256::pkcs8::DecodePublicKey;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::Path;

pub const TOTP_STEP_SECS: u64 = 30;
pub const RECOVERY_CODE_COUNT: usize = 10;
pub const MAX_PASSKEYS: usize = 20;
pub const MIN_PASSWORD_CHARS: usize = 12;
const MAX_PASSWORD_BYTES: usize = 1024;
const MAX_USERNAME_CHARS: usize = 64;
const MAX_PASSKEY_NAME_CHARS: usize = 60;
const MAX_ACCOUNT_FILE_BYTES: u64 = 1024 * 1024;
const MAX_CREDENTIAL_BYTES: usize = 1024;
const ES256: i64 = -7;

#[derive(Serialize, Deserialize, Clone)]
pub struct Passkey {
    pub id: String,
    pub name: String,
    pub public_key: String,
    pub sign_count: u32,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Account {
    pub username: String,
    pub password_hash: String,
    pub totp_secret: String,
    pub recovery: Vec<String>,
    pub passkeys: Vec<Passkey>,
    pub origin: String,
    /// The last authenticator step used, kept on disk so a code cannot be
    /// used again after a restart.
    #[serde(default)]
    pub last_step: u64,
}

impl Account {
    pub fn load(path: &Path) -> Result<Option<Account>> {
        let meta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e).context("Cannot read the account file"),
        };
        if !meta.is_file() || meta.len() > MAX_ACCOUNT_FILE_BYTES {
            bail!("The account file {} is not a normal file of a sane size", path.display());
        }
        let text = std::fs::read_to_string(path).context("Cannot read the account file")?;
        let account = serde_json::from_str(&text).context("The account file is damaged")?;
        Ok(Some(account))
    }

    /// Writes beside the real file, then renames, so a crash never leaves half an
    /// account. `first` refuses to replace an account that already exists.
    pub fn save(&self, path: &Path, first: bool) -> Result<()> {
        if first && std::fs::symlink_metadata(path).is_ok() {
            bail!("An account already exists");
        }
        let tmp = path.with_extension("json.tmp");
        let _ = std::fs::remove_file(&tmp);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&tmp).context("Cannot write the account file")?;
        file.write_all(serde_json::to_string_pretty(self)?.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&tmp, path).context("Cannot save the account file")?;
        Ok(())
    }

    pub fn secret_bytes(&self) -> Vec<u8> {
        B64.decode(&self.totp_secret).unwrap_or_default()
    }

    /// Uses up a recovery code if it matches one, so each works only once.
    pub fn take_recovery_code(&mut self, code: &str) -> bool {
        let hashed = hash_recovery_code(code);
        match self.recovery.iter().position(|h| constant_time_eq(h.as_bytes(), hashed.as_bytes())) {
            Some(i) => {
                self.recovery.remove(i);
                true
            }
            None => false,
        }
    }
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

pub fn b64(bytes: &[u8]) -> String {
    B64.encode(bytes)
}

/// A fixed id for the account that passkeys store, made from the username.
pub fn user_handle(username: &str) -> String {
    b64(&Sha256::digest(format!("notespice:{username}").as_bytes())[..16])
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

pub fn check_username(name: &str) -> Result<()> {
    let n = name.chars().count();
    if n == 0 || n > MAX_USERNAME_CHARS || name.chars().any(char::is_control) || name.trim() != name {
        bail!("Username must be 1 to {MAX_USERNAME_CHARS} characters, with no spaces at either end");
    }
    Ok(())
}

pub fn check_new_password(password: &str) -> Result<()> {
    if password.chars().count() < MIN_PASSWORD_CHARS || password.len() > MAX_PASSWORD_BYTES {
        bail!("Password must be at least {MIN_PASSWORD_CHARS} characters");
    }
    Ok(())
}

pub fn check_passkey_name(name: &str) -> Result<String> {
    let name = name.trim();
    let n = name.chars().count();
    if n == 0 || n > MAX_PASSKEY_NAME_CHARS || name.chars().any(char::is_control) {
        bail!("Name must be 1 to {MAX_PASSKEY_NAME_CHARS} characters");
    }
    Ok(name.to_string())
}

/// The address the app is reached at, as the browser reports it. Passkeys are
/// tied to its host name, and browsers allow them only over https or on localhost.
pub fn check_origin(origin: &str) -> Result<String> {
    let origin = origin.trim_end_matches('/').to_ascii_lowercase();
    let host_port = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://").filter(|h| rp_id_of(h) == "localhost"))
        .context("Site address must start with https://")?;
    let host = rp_id_of(host_port);
    let port_ok = host_port[host.len()..]
        .strip_prefix(':')
        .map_or(host_port.len() == host.len(), |p| p.parse::<u16>().is_ok_and(|n| n > 0));
    let host_ok = !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|l| !l.is_empty() && l.len() <= 63)
        && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    if !host_ok || !port_ok {
        bail!("Site address must look like https://notes.example.com");
    }
    Ok(origin)
}

fn rp_id_of(host_port: &str) -> &str {
    host_port.split(':').next().unwrap_or("")
}

/// The passkey "relying party" id: the host name part of the site address.
pub fn rp_id(origin: &str) -> &str {
    rp_id_of(origin.split("://").nth(1).unwrap_or(""))
}


pub fn totp(secret: &[u8], step: u64) -> u32 {
    let mut mac = <Hmac<Sha1> as KeyInit>::new_from_slice(secret).expect("HMAC takes any key length");
    mac.update(&step.to_be_bytes());
    let hash = mac.finalize().into_bytes();
    let offset = (hash[hash.len() - 1] & 0x0f) as usize;
    let word = u32::from_be_bytes([hash[offset], hash[offset + 1], hash[offset + 2], hash[offset + 3]]);
    (word & 0x7fff_ffff) % 1_000_000
}

/// Accepts the code for the current 30-second step or one either side, but
/// never a step at or before `last_step`, so a code cannot be used twice.
pub fn check_totp(secret: &[u8], code: &str, now_secs: u64, last_step: u64) -> Option<u64> {
    let code = code.trim();
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) || secret.is_empty() {
        return None;
    }
    let now = now_secs / TOTP_STEP_SECS;
    [now.saturating_sub(1), now, now + 1]
        .into_iter()
        .filter(|&step| step > last_step)
        .find(|&step| constant_time_eq(format!("{:06}", totp(secret, step)).as_bytes(), code.as_bytes()))
}

pub fn base32(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::new();
    for chunk in bytes.chunks(5) {
        let mut buf = [0u8; 5];
        buf[..chunk.len()].copy_from_slice(chunk);
        let bits = buf.iter().fold(0u64, |acc, &b| (acc << 8) | b as u64);
        for i in 0..(chunk.len() * 8).div_ceil(5) {
            out.push(ALPHABET[((bits >> (35 - i * 5)) & 31) as usize] as char);
        }
    }
    out
}

pub fn otpauth_uri(username: &str, secret: &[u8]) -> String {
    let label: String = username
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect();
    format!("otpauth://totp/Notespice:{label}?secret={}&issuer=Notespice&digits=6&period=30", base32(secret))
}

pub fn qr_svg(text: &str) -> Result<String> {
    let code = qrcode::QrCode::new(text.as_bytes()).context("Cannot draw the QR code")?;
    Ok(code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(200, 200)
        .dark_color(qrcode::render::svg::Color("#000000"))
        .light_color(qrcode::render::svg::Color("#ffffff"))
        .build())
}


fn normalise_recovery_code(code: &str) -> String {
    code.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect()
}

pub fn hash_recovery_code(code: &str) -> String {
    Sha256::digest(normalise_recovery_code(code).as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Ten fresh codes of 16 letters and digits (80 bits each), shown as xxxx-xxxx-xxxx-xxxx.
pub fn new_recovery_codes() -> Vec<String> {
    (0..RECOVERY_CODE_COUNT)
        .map(|_| {
            let raw = base32(&random_bytes::<10>()).to_ascii_lowercase();
            raw.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
        })
        .collect()
}


#[derive(Deserialize)]
struct ClientData {
    #[serde(rename = "type")]
    kind: String,
    challenge: String,
    origin: String,
}

pub fn decode_b64(field: &str, what: &str) -> Result<Vec<u8>> {
    if field.len() > MAX_CREDENTIAL_BYTES * 2 {
        bail!("{what} is too long");
    }
    B64.decode(field.trim_end_matches('=')).with_context(|| format!("The {what} is not valid"))
}

/// Returns the challenge the browser signed, once the type and origin match.
pub fn check_client_data(json: &[u8], kind: &str, origin: &str) -> Result<String> {
    let data: ClientData = serde_json::from_slice(json).context("Passkey reply is not valid")?;
    if data.kind != kind {
        bail!("Passkey reply is for the wrong step");
    }
    if data.origin != origin {
        bail!("Passkey was used on a different site address ({}); the address under Login settings is {origin}", data.origin);
    }
    Ok(data.challenge)
}

/// Checks the host and the "user present" and "user verified" flags, and returns
/// the signature counter.
pub fn check_authenticator_data(data: &[u8], origin: &str) -> Result<u32> {
    if data.len() < 37 {
        bail!("Passkey reply is too short");
    }
    if !constant_time_eq(&data[..32], &Sha256::digest(rp_id(origin).as_bytes())) {
        bail!("Passkey belongs to a different site");
    }
    let flags = data[32];
    if flags & 0x01 == 0 || flags & 0x04 == 0 {
        bail!("The passkey did not check a fingerprint, face or PIN");
    }
    Ok(u32::from_be_bytes([data[33], data[34], data[35], data[36]]))
}

pub fn check_public_key(spki: &[u8], algorithm: i64) -> Result<()> {
    if algorithm != ES256 {
        bail!("This passkey uses a kind of key Notespice does not support");
    }
    VerifyingKey::from_public_key_der(spki).map(|_| ()).map_err(|_| anyhow::anyhow!("Passkey key is not valid"))
}

pub fn verify_signature(spki: &[u8], authenticator_data: &[u8], client_data_json: &[u8], der_signature: &[u8]) -> Result<()> {
    let key = VerifyingKey::from_public_key_der(spki).map_err(|_| anyhow::anyhow!("Stored passkey is damaged"))?;
    let signature = Signature::from_der(der_signature).map_err(|_| anyhow::anyhow!("Passkey signature is not valid"))?;
    let mut signed = authenticator_data.to_vec();
    signed.extend_from_slice(&Sha256::digest(client_data_json));
    key.verify(&signed, &signature).map_err(|_| anyhow::anyhow!("Passkey signature does not match"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Signer;
    use p256::ecdsa::SigningKey;
    use p256::pkcs8::EncodePublicKey;

    const ORIGIN: &str = "https://notes.example.com";

    #[test]
    fn totp_matches_rfc_6238_vectors() {
        let secret = b"12345678901234567890";
        assert_eq!(totp(secret, 59 / 30), 287082);
        assert_eq!(totp(secret, 1111111109 / 30), 81804);
        assert_eq!(totp(secret, 1234567890 / 30), 5924);
        assert_eq!(totp(secret, 2000000000 / 30), 279037);
    }

    #[test]
    fn totp_code_works_once_and_only_near_now() {
        let secret = b"12345678901234567890";
        let now = 1111111109;
        let step = check_totp(secret, "081804", now, 0).unwrap();
        assert_eq!(check_totp(secret, "081804", now, step), None);
        assert_eq!(check_totp(secret, "081804", now + 120, 0), None);
        assert_eq!(check_totp(secret, "81804", now, 0), None);
        assert_eq!(check_totp(secret, "08180a", now, 0), None);
        assert_eq!(check_totp(b"", "081804", now, 0), None);
    }

    #[test]
    fn base32_matches_rfc_4648() {
        assert_eq!(base32(b"f"), "MY");
        assert_eq!(base32(b"fooba"), "MZXW6YTB");
        assert_eq!(base32(b"foobar"), "MZXW6YTBOI");
    }

    #[test]
    fn recovery_code_works_once_with_any_spacing() {
        let codes = new_recovery_codes();
        assert_eq!(codes.len(), RECOVERY_CODE_COUNT);
        let mut account = account_with(codes.iter().map(|c| hash_recovery_code(c)).collect());
        let spaced = codes[3].to_uppercase().replace('-', " ");
        assert!(account.take_recovery_code(&spaced));
        assert!(!account.take_recovery_code(&codes[3]));
        assert_eq!(account.recovery.len(), RECOVERY_CODE_COUNT - 1);
    }

    #[test]
    fn site_address_rules() {
        assert_eq!(check_origin("https://Notes.Example.com/").unwrap(), ORIGIN);
        assert!(check_origin("https://notes.example.com:8443").is_ok());
        assert!(check_origin("http://localhost:8099").is_ok());
        for bad in ["http://notes.example.com", "https://", "https://a..b", "https://a/b", "https://a:0", "https://a:99999", "ftp://a", "https://a b"] {
            assert!(check_origin(bad).is_err(), "{bad} was accepted");
        }
        assert_eq!(rp_id("https://notes.example.com:8443"), "notes.example.com");
    }

    #[test]
    fn username_and_password_rules() {
        assert!(check_username("john").is_ok());
        assert!(check_username("").is_err());
        assert!(check_username(" john").is_err());
        assert!(check_username("jo\u{7}hn").is_err());
        assert!(check_new_password("short").is_err());
        assert!(check_new_password("long enough pass").is_ok());
    }

    fn account_with(recovery: Vec<String>) -> Account {
        Account {
            username: "john".into(),
            password_hash: String::new(),
            totp_secret: b64(b"12345678901234567890"),
            recovery,
            passkeys: Vec::new(),
            origin: ORIGIN.into(),
            last_step: 0,
        }
    }

    fn auth_data(rp: &str, flags: u8, count: u32) -> Vec<u8> {
        let mut data = Sha256::digest(rp.as_bytes()).to_vec();
        data.push(flags);
        data.extend_from_slice(&count.to_be_bytes());
        data
    }

    #[test]
    fn passkey_signature_is_checked() {
        let signing = SigningKey::from_slice(&[7u8; 32]).unwrap();
        let spki = signing.verifying_key().to_public_key_der().unwrap().as_bytes().to_vec();
        check_public_key(&spki, ES256).unwrap();
        assert!(check_public_key(&spki, -257).is_err());
        let data = auth_data("notes.example.com", 0x05, 3);
        assert_eq!(check_authenticator_data(&data, ORIGIN).unwrap(), 3);
        let client = br#"{"type":"webauthn.get","challenge":"abc","origin":"https://notes.example.com"}"#;
        assert_eq!(check_client_data(client, "webauthn.get", ORIGIN).unwrap(), "abc");
        let mut signed = data.clone();
        signed.extend_from_slice(&Sha256::digest(client));
        let sig: Signature = signing.sign(&signed);
        let der = sig.to_der();
        verify_signature(&spki, &data, client, der.as_bytes()).unwrap();
        let tampered = br#"{"type":"webauthn.get","challenge":"abd","origin":"https://notes.example.com"}"#;
        assert!(verify_signature(&spki, &data, tampered, der.as_bytes()).is_err());
    }

    #[test]
    fn passkey_replies_for_the_wrong_place_are_refused() {
        assert!(check_authenticator_data(&auth_data("evil.example.com", 0x05, 0), ORIGIN).is_err());
        assert!(check_authenticator_data(&auth_data("notes.example.com", 0x01, 0), ORIGIN).is_err());
        assert!(check_authenticator_data(&[0u8; 10], ORIGIN).is_err());
        let client = br#"{"type":"webauthn.get","challenge":"abc","origin":"https://evil.example.com"}"#;
        assert!(check_client_data(client, "webauthn.get", ORIGIN).is_err());
        let wrong_step = br#"{"type":"webauthn.create","challenge":"abc","origin":"https://notes.example.com"}"#;
        assert!(check_client_data(wrong_step, "webauthn.get", ORIGIN).is_err());
    }

    #[test]
    fn account_file_is_written_once_and_read_back() {
        let dir = std::env::temp_dir().join(format!("notespice-account-{}", b64(&random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("account.json");
        assert!(Account::load(&path).unwrap().is_none());
        let account = account_with(vec![]);
        account.save(&path, true).unwrap();
        assert!(account.save(&path, true).is_err());
        account.save(&path, false).unwrap();
        assert_eq!(Account::load(&path).unwrap().unwrap().username, "john");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::write(&path, "not json").unwrap();
        assert!(Account::load(&path).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
