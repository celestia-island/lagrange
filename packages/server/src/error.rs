//! Error → HTTP response mapping.
//!
//! [`ApiError`] wraps a [`lagrange_protocol::ProtocolError`] and knows the HTTP
//! status it maps to. The axum layer turns any `Result<_, ApiError>` into a
//! JSON `ProtocolError` body with the right status code.

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use lagrange_protocol::ProtocolError;

/// The server-side error type. Carries the protocol error + the HTTP status.
#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub inner: ProtocolError,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.status, self.inner.message)
    }
}

impl std::error::Error for ApiError {}

impl ApiError {
    pub fn new(status: StatusCode, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            inner: ProtocolError::new(code, message),
        }
    }

    pub fn unauthorized(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthorized", msg)
    }

    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "forbidden", msg)
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", msg)
    }

    pub fn conflict(code: impl Into<String>, msg: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, msg)
    }

    pub fn bad_request(code: impl Into<String>, msg: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, msg)
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", msg)
    }

    /// Map a protocol-layer [`ProtocolError`] to an HTTP status by its code.
    /// This is the single place that decides status codes, so adding a new
    /// error code only touches here.
    pub fn from_protocol(err: ProtocolError) -> Self {
        let status = match err.code.as_str() {
            "validation" => StatusCode::BAD_REQUEST,
            "unauthorized" => StatusCode::UNAUTHORIZED,
            "forbidden" => StatusCode::FORBIDDEN,
            "not_found" => StatusCode::NOT_FOUND,
            "thread_locked" => StatusCode::CONFLICT,
            "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self { status, inner: err }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(self.inner)).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_error_codes_map_to_expected_http_statuses() {
        let cases = [
            ("validation", StatusCode::BAD_REQUEST),
            ("unauthorized", StatusCode::UNAUTHORIZED),
            ("forbidden", StatusCode::FORBIDDEN),
            ("not_found", StatusCode::NOT_FOUND),
            ("thread_locked", StatusCode::CONFLICT),
            ("rate_limited", StatusCode::TOO_MANY_REQUESTS),
            ("unknown_code", StatusCode::INTERNAL_SERVER_ERROR),
        ];
        for (code, want) in cases {
            let err = ApiError::from_protocol(ProtocolError::new(code, "msg"));
            assert_eq!(err.status, want, "code={code}");
            assert!(err.to_string().contains("msg"));
        }
    }

    #[test]
    fn constructors_set_status_and_code() {
        assert_eq!(ApiError::unauthorized("x").status, StatusCode::UNAUTHORIZED);
        assert_eq!(ApiError::forbidden("x").status, StatusCode::FORBIDDEN);
        assert_eq!(ApiError::not_found("x").status, StatusCode::NOT_FOUND);
        let conflict = ApiError::conflict("duplicate", "dup");
        assert_eq!(conflict.status, StatusCode::CONFLICT);
        assert_eq!(conflict.inner.code, "duplicate");
        assert_eq!(
            ApiError::bad_request("validation", "x").status,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            ApiError::internal("x").status,
            StatusCode::INTERNAL_SERVER_ERROR
        );

        let resp = ApiError::not_found("gone").into_response();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }
}
