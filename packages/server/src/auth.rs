//! Local authentication: argon2-hashed admin accounts + stateless JWT.
//!
//! This is deliberately self-contained so `lagrange-server` has no hard
//! dependency on the heavier `kirino` RBAC framework. The account store is a
//! tiny sqlite table next to the comment tables; a `create-admin` bootstrap
//! seeds the first moderator. JWTs carry the author identity and a `mod`
//! flag, decoded per-request into a [`Caller`].

use argon2::{
    password_hash::{
        rand_core::RngCore, PasswordHash, PasswordHasher, PasswordVerifier, SaltString,
    },
    Argon2,
};
use jiff::Timestamp;
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use lagrange_protocol::{Author, Caller, IdentityKind};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;

/// JWT claims. `sub` is the account id; `mod` flags moderators.
#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub name: String,
    pub moderator: bool,
    pub exp: usize,
}

/// The symmetric secret used to sign JWTs. Generated on first run if absent.
pub struct AuthState {
    encode: EncodingKey,
    decode: DecodingKey,
}

impl AuthState {
    pub fn new(secret: &[u8]) -> Self {
        Self {
            encode: EncodingKey::from_secret(secret),
            decode: DecodingKey::from_secret(secret),
        }
    }

    pub fn issue(&self, account: &Account) -> Result<String, ApiError> {
        // 30 days as an absolute duration: the token carries an epoch-second
        // expiry, so calendar-day semantics are not observable here.
        let exp =
            (Timestamp::now() + jiff::SignedDuration::from_hours(30 * 24)).as_second() as usize;
        let claims = Claims {
            sub: account.id.clone(),
            name: account.name.clone(),
            moderator: account.moderator,
            exp,
        };
        encode(&Header::default(), &claims, &self.encode)
            .map_err(|e| ApiError::internal(format!("jwt encode: {e}")))
    }

    pub fn verify(&self, token: &str) -> Result<Claims, ApiError> {
        decode::<Claims>(token.trim(), &self.decode, &Validation::default())
            .map(|d| d.claims)
            .map_err(|_| ApiError::unauthorized("invalid or expired token"))
    }
}

/// Generate a cryptographically random 32-byte JWT signing secret from OsRng.
pub fn generate_jwt_secret() -> [u8; 32] {
    let mut bytes = [0u8; 32];
    argon2::password_hash::rand_core::OsRng.fill_bytes(&mut bytes);
    bytes
}

/// Parse a configured JWT secret string, rejecting empty/whitespace-only values
/// instead of silently signing tokens with a zero-length HMAC key.
pub fn parse_jwt_secret(raw: Option<&str>) -> Result<Option<Vec<u8>>, ApiError> {
    match raw {
        None => Ok(None),
        Some(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Err(ApiError::bad_request(
                    "validation",
                    "JWT secret must not be empty",
                ));
            }
            Ok(Some(trimmed.as_bytes().to_vec()))
        }
    }
}

/// A local account row.
#[derive(Debug, Clone)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub moderator: bool,
}

impl Account {
    /// Project this local account into the protocol [`Author`] shape.
    pub fn to_author(&self) -> Author {
        Author {
            id: Some(self.id.clone()),
            name: self.name.clone(),
            avatar: None,
            identity_kind: IdentityKind::Local,
            external_id: None,
        }
    }
}

/// Hash a password with argon2.
pub fn hash_password(password: &str) -> Result<String, ApiError> {
    let salt = SaltString::generate(&mut argon2::password_hash::rand_core::OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| ApiError::internal(format!("argon2 hash: {e}")))
}

/// Verify a password against a stored argon2 hash.
pub fn verify_password(hash: &str, password: &str) -> Result<bool, ApiError> {
    let parsed =
        PasswordHash::new(hash).map_err(|e| ApiError::internal(format!("argon2 parse: {e}")))?;
    Ok(Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok())
}

/// Turn JWT claims into a protocol [`Caller`]. Non-moderator authenticated
/// users map to [`Caller::Authenticated`]; moderators to [`Caller::Moderator`].
pub fn claims_to_caller(claims: &Claims) -> Caller {
    let author = Author {
        id: Some(claims.sub.clone()),
        name: claims.name.clone(),
        avatar: None,
        identity_kind: IdentityKind::Local,
        external_id: None,
    };
    if claims.moderator {
        Caller::Moderator(author)
    } else {
        Caller::Authenticated(author)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_round_trips() {
        let hash = hash_password("hunter2").unwrap();
        assert!(verify_password(&hash, "hunter2").unwrap());
        assert!(!verify_password(&hash, "wrong").unwrap());
    }

    #[test]
    fn jwt_round_trips() {
        let state = AuthState::new(b"test-secret");
        let account = Account {
            id: "u1".into(),
            name: "Alice".into(),
            moderator: true,
        };
        let token = state.issue(&account).unwrap();
        let claims = state.verify(&token).unwrap();
        assert_eq!(claims.sub, "u1");
        assert!(claims.moderator);
        let caller = claims_to_caller(&claims);
        assert!(caller.is_moderator());
    }

    #[test]
    fn bad_token_rejected() {
        let state = AuthState::new(b"test-secret");
        assert!(state.verify("garbage").is_err());
    }

    #[test]
    fn different_secrets_reject_each_other() {
        let issuer = AuthState::new(b"secret-a");
        let verifier = AuthState::new(b"secret-b");
        let token = issuer
            .issue(&Account {
                id: "u".into(),
                name: "U".into(),
                moderator: false,
            })
            .unwrap();
        assert!(verifier.verify(&token).is_err());
    }

    #[test]
    fn verify_password_rejects_malformed_hash_and_jwt_trims_whitespace() {
        assert!(verify_password("not-a-phc-hash", "pw").is_err());

        let state = AuthState::new(b"test-secret");
        let account = Account {
            id: "u2".into(),
            name: "Bob".into(),
            moderator: false,
        };
        assert_eq!(account.to_author().id.as_deref(), Some("u2"));
        assert_eq!(account.to_author().name, "Bob");

        let token = state.issue(&account).unwrap();
        let padded = format!("  {token}\n");
        let claims = state.verify(&padded).unwrap();
        assert_eq!(claims.sub, "u2");
        assert!(!claims.moderator);
        let caller = claims_to_caller(&claims);
        assert!(!caller.is_moderator());
        assert!(!caller.is_anonymous());
    }

    #[test]
    fn generate_and_parse_jwt_secret_guards() {
        let a = generate_jwt_secret();
        let b = generate_jwt_secret();
        assert_eq!(a.len(), 32);
        assert_ne!(a, b, "OsRng must not produce identical 32-byte secrets");

        assert_eq!(parse_jwt_secret(None).unwrap(), None);
        assert_eq!(
            parse_jwt_secret(Some("  my-secret  ")).unwrap(),
            Some(b"my-secret".to_vec())
        );
        assert!(parse_jwt_secret(Some("")).is_err());
        assert!(parse_jwt_secret(Some("   \t\n ")).is_err());
    }
}
