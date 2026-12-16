//! Mosaic core: the only code that touches a vault. The app, CLI and MCP server are thin front ends over it.

pub mod agents;
pub mod api;
pub mod app_install;
pub mod backup;
pub mod calendar_subscriptions;
pub mod chat;
pub mod days;
pub mod diag;
pub mod error;
pub mod history;
pub mod http;
pub mod index;
pub mod index_health;
pub mod kind;
pub mod links;
pub mod mcp_setup;
pub mod parse;
pub mod paths;
pub mod pdf_text;
pub mod planner;
pub mod preferences;
pub mod query;
pub mod render;
pub mod review;
pub mod route;
pub mod schedule;
pub mod settings;
pub mod task_board;
pub mod templates;
pub mod tessera;
pub mod timing;
pub mod validate;
pub mod vault;
pub mod vault_id;
pub mod vault_state;
pub mod watch;
pub mod workflow;
pub mod workflow_approval;

pub use api::{FileService, LinkService, Workspace};
pub use error::{Error, Result};
pub use kind::FileKind;
pub use vault::{Entry, FileContent, Vault, Written};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
