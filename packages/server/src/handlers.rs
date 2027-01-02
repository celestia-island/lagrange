//! HTTP handlers — thin JSON ↔ [`CommentService`] adapters.
//!
//! Each handler: (1) resolves the [`Caller`] from the `Authorization` header,
//! (2) parses the JSON body / query, (3) delegates to the protocol trait,
//! (4) returns the protocol types as JSON. Error mapping lives in
//! [`crate::error`], so handlers only deal with `Result<_, ApiError>`.

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    response::IntoResponse,
    Json,
};
use lagrange_protocol::{
    api::{Caller, CommentService, ListComments, ThreadLookup},
    types::*,
    CommentList, Thread,
};
use serde::Deserialize;

use crate::error::ApiError;
use crate::store::AppState;

/// Resolve a [`Caller`] from the request. `Authorization: Bearer <jwt>`
/// authenticates; absence → anonymous. Anonymous callers get a fingerprint
/// derived from a header so rate-limiting can still work.
pub fn caller_from_headers(
    headers: &HeaderMap,
    auth: &crate::auth::AuthState,
) -> Result<Caller, ApiError> {
    if let Some(value) = headers.get(axum::http::header::AUTHORIZATION) {
        let raw = value
            .to_str()
            .map_err(|_| ApiError::unauthorized("invalid authorization header"))?;
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let mut parts = trimmed.splitn(2, char::is_whitespace);
            let scheme = parts.next().unwrap_or("");
            let token = parts.next().unwrap_or("").trim();
            if scheme.eq_ignore_ascii_case("bearer") {
                if token.is_empty() {
                    return Err(ApiError::unauthorized("missing bearer token"));
                }
                let claims = auth.verify(token)?;
                return Ok(crate::auth::claims_to_caller(&claims));
            }
            return Err(ApiError::unauthorized("unsupported authorization scheme"));
        }
    }
    let fingerprint = headers
        .get("x-client-fingerprint")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Ok(Caller::Anonymous { fingerprint })
}

// ── query params ──────────────────────────────────────────────────────────

#[derive(Deserialize)]
pub struct NodeQuery {
    pub node: String,
}

#[derive(Deserialize)]
pub struct CommentsQuery {
    pub thread: String,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Deserialize)]
pub struct ModQuery {
    #[serde(default = "default_mod_filter")]
    pub filter: String,
}

fn default_mod_filter() -> String {
    "pending".to_string()
}

fn parse_mod_filter(s: &str) -> Result<ModerationFilter, ApiError> {
    match s {
        "pending" => Ok(ModerationFilter::Pending),
        "spam" => Ok(ModerationFilter::Spam),
        "deleted" => Ok(ModerationFilter::Deleted),
        "all" => Ok(ModerationFilter::All),
        other => Err(ApiError::bad_request(
            "validation",
            format!("unknown filter '{other}'"),
        )),
    }
}

// ── thread + comment routes ───────────────────────────────────────────────

pub async fn get_thread(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<NodeQuery>,
) -> Result<axum::response::Response, ApiError> {
    let caller = caller_from_headers(&headers, &state.auth)?;
    match state.store.get_thread(&q.node, &caller) {
        Ok(ThreadLookup::Found(t)) => Ok(Json(ThreadResponse::Found(t)).into_response()),
        Ok(ThreadLookup::Missing { node_id }) => {
            Ok(Json(ThreadResponse::Missing { node_id }).into_response())
        }
        Err(e) => Err(ApiError::from_protocol(e)),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case", tag = "status")]
enum ThreadResponse {
    Found(Thread),
    Missing { node_id: String },
}

pub async fn list_comments(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CommentsQuery>,
) -> Result<Json<CommentList>, ApiError> {
    let caller = caller_from_headers(&headers, &state.auth)?;
    let req = ListComments {
        thread_id: q.thread,
        cursor: q.cursor,
        limit: q.limit,
    };
    state
        .store
        .list_comments(&req, &caller)
        .map(Json)
        .map_err(ApiError::from_protocol)
}

pub async fn create_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateComment>,
) -> Result<(axum::http::StatusCode, Json<Comment>), ApiError> {
    let caller = caller_from_headers(&headers, &state.auth)?;
    state
        .store
        .create_comment(&body, &caller)
        .map(|c| (axum::http::StatusCode::CREATED, Json(c)))
        .map_err(ApiError::from_protocol)
}

pub async fn edit_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<EditComment>,
) -> Result<Json<Comment>, ApiError> {
    let caller = caller_from_headers(&headers, &state.auth)?;
    state
        .store
        .edit_comment(&id, &body, &caller)
        .map(Json)
        .map_err(ApiError::from_protocol)
}

pub async fn delete_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, ApiError> {
    let caller = caller_from_headers(&headers, &state.auth)?;
    state
        .store
        .delete_comment(&id, &caller)
        .map(|_| axum::http::StatusCode::NO_CONTENT)
        .map_err(ApiError::from_protocol)
}

#[derive(Deserialize)]
pub struct VoteBody {
    pub dir: VoteDir,
}

pub async fn vote(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<VoteBody>,
) -> Result<Json<VoteSummary>, ApiError> {
    let caller = caller_from_headers(&headers, &state.auth)?;
    state
        .store
        .vote(&id, body.dir, &caller)
        .map(Json)
        .map_err(ApiError::from_protocol)
}

// ── moderation routes ─────────────────────────────────────────────────────

pub async fn list_moderation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ModQuery>,
) -> Result<Json<CommentList>, ApiError> {
    let caller = caller_from_headers(&headers, &state.auth)?;
    let filter = parse_mod_filter(&q.filter)?;
    state
        .store
        .list_moderation(filter, &caller)
        .map(Json)
        .map_err(ApiError::from_protocol)
}

#[derive(Deserialize)]
pub struct ModActionBody {
    pub action: ModerationAction,
}

pub async fn moderate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<ModActionBody>,
) -> Result<Json<Comment>, ApiError> {
    let caller = caller_from_headers(&headers, &state.auth)?;
    state
        .store
        .moderate(&id, body.action, &caller)
        .map(Json)
        .map_err(ApiError::from_protocol)
}

// ── auth routes ───────────────────────────────────────────────────────────

#[derive(Deserialize)]
pub struct LoginBody {
    pub name: String,
    pub password: String,
}

#[derive(serde::Serialize)]
pub struct LoginResponse {
    pub token: String,
    pub author: Author,
    pub moderator: bool,
}

pub async fn login(
    State(state): State<AppState>,
    Json(body): Json<LoginBody>,
) -> Result<Json<LoginResponse>, ApiError> {
    let account = state.verify_login(&body.name, &body.password)?;
    let token = state.auth.issue(&account)?;
    Ok(Json(LoginResponse {
        token,
        author: account.to_author(),
        moderator: account.moderator,
    }))
}

pub async fn me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = caller_from_headers(&headers, &state.auth)?;
    match caller {
        Caller::Anonymous { .. } => Ok(Json(serde_json::json!({
            "authenticated": false
        }))),
        Caller::Authenticated(a) => Ok(Json(serde_json::json!({
            "authenticated": true,
            "moderator": false,
            "author": a,
        }))),
        Caller::Moderator(a) => Ok(Json(serde_json::json!({
            "authenticated": true,
            "moderator": true,
            "author": a,
        }))),
    }
}

// ── health ────────────────────────────────────────────────────────────────

pub async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "status": "ok",
        "protocol": lagrange_protocol::PROTOCOL_VERSION,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn parse_mod_filter_accepts_known_and_rejects_unknown() {
        assert_eq!(default_mod_filter(), "pending");
        assert_eq!(
            parse_mod_filter("pending").unwrap(),
            ModerationFilter::Pending
        );
        assert_eq!(parse_mod_filter("spam").unwrap(), ModerationFilter::Spam);
        assert_eq!(
            parse_mod_filter("deleted").unwrap(),
            ModerationFilter::Deleted
        );
        assert_eq!(parse_mod_filter("all").unwrap(), ModerationFilter::All);
        let err = parse_mod_filter("bogus").unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::BAD_REQUEST);
        assert_eq!(err.inner.code, "validation");
    }

    #[test]
    fn caller_from_headers_handles_bearer_case_malformed_and_anonymous() {
        let auth = crate::auth::AuthState::new(b"handler-test-secret");
        let token = auth
            .issue(&crate::auth::Account {
                id: "u1".into(),
                name: "Alice".into(),
                moderator: true,
            })
            .unwrap();

        // Absent Authorization header -> anonymous (fingerprint trimmed, blank -> None).
        let mut h = HeaderMap::new();
        h.insert("x-client-fingerprint", HeaderValue::from_static("  fp-1  "));
        assert_eq!(
            caller_from_headers(&h, &auth).unwrap(),
            Caller::Anonymous {
                fingerprint: Some("fp-1".into())
            }
        );

        let mut blank_fp = HeaderMap::new();
        blank_fp.insert("x-client-fingerprint", HeaderValue::from_static("   "));
        assert_eq!(
            caller_from_headers(&blank_fp, &auth).unwrap(),
            Caller::Anonymous { fingerprint: None }
        );

        // Blank Authorization header -> anonymous.
        let mut empty_auth = HeaderMap::new();
        empty_auth.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("   "),
        );
        assert!(caller_from_headers(&empty_auth, &auth)
            .unwrap()
            .is_anonymous());

        // Case-insensitive Bearer scheme works.
        let mut lower_bearer = HeaderMap::new();
        lower_bearer.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_str(&format!("bearer {token}")).unwrap(),
        );
        let caller = caller_from_headers(&lower_bearer, &auth).unwrap();
        assert!(caller.is_moderator());

        // Non-bearer scheme (e.g. Basic) and empty/malformed Bearer tokens are rejected.
        for bad in [
            "Basic dXNlcjpwYXNz",
            "Bearer",
            "Bearer   ",
            "Bearer bad.jwt.token",
        ] {
            let mut bad_h = HeaderMap::new();
            bad_h.insert(
                axum::http::header::AUTHORIZATION,
                HeaderValue::from_str(bad).unwrap(),
            );
            let err = caller_from_headers(&bad_h, &auth).unwrap_err();
            assert_eq!(
                err.status,
                axum::http::StatusCode::UNAUTHORIZED,
                "hdr={bad}"
            );
        }

        // Non-UTF-8 Authorization header is rejected with 401.
        let mut non_utf8 = HeaderMap::new();
        non_utf8.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_bytes(b"Bearer \xff").unwrap(),
        );
        let err = caller_from_headers(&non_utf8, &auth).unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::UNAUTHORIZED);
    }
}
