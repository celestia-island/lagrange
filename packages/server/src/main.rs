//! `lagrange-server` binary — serve the comment backend or bootstrap an admin.
//!
//! Two subcommands:
//! - `serve` — bind the HTTP server (default `0.0.0.0:8080`).
//! - `create-admin` — add a moderator account (interactive or via flags), so
//!   the admin is self-controlled rather than hardcoded.

use std::io::{self, BufRead, Write};

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use tracing::info;

use lagrange_server::{app, store::AppState};

#[derive(Parser)]
#[command(
    name = "lagrange-server",
    version,
    about = "Self-hostable lagrange comment backend"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve the HTTP comment API.
    Serve {
        /// Bind address. Default `0.0.0.0:8080`.
        #[arg(long, default_value = "0.0.0.0:8080")]
        bind: String,
        /// SQLite database path. Default `lagrange-comments.db`.
        #[arg(long, default_value = "lagrange-comments.db")]
        db: String,
        /// JWT secret. If unset, reads `LAGRANGE_JWT_SECRET` or generates a
        /// random one (logged once at startup).
        #[arg(long)]
        jwt_secret: Option<String>,
    },
    /// Create a moderator account.
    CreateAdmin {
        /// SQLite database path (must match `serve`).
        #[arg(long, default_value = "lagrange-comments.db")]
        db: String,
        /// JWT secret (must match `serve`).
        #[arg(long)]
        jwt_secret: Option<String>,
        /// Account name. If omitted, prompted interactively.
        #[arg(long)]
        name: Option<String>,
        /// Password. If omitted, prompted interactively (and confirmed).
        #[arg(long)]
        password: Option<String>,
    },
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("lagrange_server=info")),
        )
        .init();

    let cli = Cli::parse();
    match cli.command {
        Command::Serve {
            bind,
            db,
            jwt_secret,
        } => serve(bind, db, jwt_secret),
        Command::CreateAdmin {
            db,
            jwt_secret,
            name,
            password,
        } => create_admin(db, jwt_secret, name, password),
    }
}

fn resolve_secret(secret: Option<String>) -> Result<Vec<u8>> {
    resolve_secret_from(
        secret.as_deref(),
        std::env::var("LAGRANGE_JWT_SECRET").ok().as_deref(),
    )
}

fn resolve_secret_from(cli_secret: Option<&str>, env_secret: Option<&str>) -> Result<Vec<u8>> {
    if let Some(bytes) = lagrange_server::auth::parse_jwt_secret(cli_secret)
        .map_err(|e| anyhow::anyhow!("--jwt-secret: {}", e.inner.message))?
    {
        return Ok(bytes);
    }
    if let Some(bytes) = lagrange_server::auth::parse_jwt_secret(env_secret)
        .map_err(|e| anyhow::anyhow!("LAGRANGE_JWT_SECRET: {}", e.inner.message))?
    {
        return Ok(bytes);
    }
    // Generate a cryptographically random 32-byte secret from OsRng and warn —
    // it won't survive a restart, invalidating all tokens, which is the safe
    // default for a first run.
    let bytes = lagrange_server::auth::generate_jwt_secret().to_vec();
    tracing::warn!(
        "no JWT secret configured; generated a random one. \
         Set --jwt-secret or LAGRANGE_JWT_SECRET for tokens to persist across restarts."
    );
    Ok(bytes)
}

fn serve(bind: String, db: String, jwt_secret: Option<String>) -> Result<()> {
    let secret = resolve_secret(jwt_secret)?;
    let state = AppState::open(&db, &secret).context("open database")?;
    let app = app(state);

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        let listener = tokio::net::TcpListener::bind(&bind)
            .await
            .with_context(|| format!("bind {bind}"))?;
        info!(
            "lagrange-server listening on http://{bind}  (protocol {})",
            lagrange_protocol::PROTOCOL_VERSION
        );
        axum::serve(listener, app).await.context("serve")
    })?;
    Ok(())
}

fn create_admin(
    db: String,
    jwt_secret: Option<String>,
    name: Option<String>,
    password: Option<String>,
) -> Result<()> {
    let secret = resolve_secret(jwt_secret)?;
    let state = AppState::open(&db, &secret).context("open database")?;

    let name = match name {
        Some(n) => n,
        None => prompt("Admin username: ")?,
    };
    let name = name.trim();
    if name.is_empty() {
        anyhow::bail!("input required");
    }
    let password = match password {
        Some(p) => p,
        None => {
            let p1 = prompt_secret("Password: ")?;
            let p2 = prompt_secret("Confirm:    ")?;
            if p1 != p2 {
                anyhow::bail!("passwords did not match");
            }
            p1
        }
    };
    if password.chars().count() < 8 {
        anyhow::bail!("password must be at least 8 characters");
    }

    let hash =
        lagrange_server::auth::hash_password(&password).map_err(|e| anyhow::anyhow!("{e}"))?;
    let account = state
        .create_account(name, &hash, true)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    info!(
        "created moderator account '{}' (id={})",
        account.name, account.id
    );
    println!("✓ moderator '{}' created", account.name);
    Ok(())
}

fn prompt(msg: &str) -> Result<String> {
    let mut stdout = io::stdout();
    stdout.write_all(msg.as_bytes())?;
    stdout.flush()?;
    let stdin = io::stdin();
    let mut line = String::new();
    stdin.lock().read_line(&mut line)?;
    let trimmed = line.trim().to_string();
    if trimmed.is_empty() {
        anyhow::bail!("input required");
    }
    Ok(trimmed)
}

fn prompt_secret(msg: &str) -> Result<String> {
    let password = rpassword::prompt_password(msg).context("read password")?;
    if password.is_empty() {
        anyhow::bail!("password required");
    }
    Ok(password)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_secret_prefers_cli_then_env_then_osrng_and_rejects_blank() {
        // Explicit CLI secret wins over env.
        assert_eq!(
            resolve_secret_from(Some(" cli-key "), Some("env-key")).unwrap(),
            b"cli-key"
        );
        // Env secret used when CLI is absent.
        assert_eq!(
            resolve_secret_from(None, Some(" env-key ")).unwrap(),
            b"env-key"
        );
        // Blank CLI or env secret fails loud instead of signing with empty HMAC key.
        assert!(resolve_secret_from(Some("   "), Some("env-key")).is_err());
        assert!(resolve_secret_from(None, Some("")).is_err());
        // Both absent -> random 32-byte OsRng secret (two calls differ).
        let r1 = resolve_secret_from(None, None).unwrap();
        let r2 = resolve_secret_from(None, None).unwrap();
        assert_eq!(r1.len(), 32);
        assert_eq!(r2.len(), 32);
        assert_ne!(r1, r2);
    }
}
