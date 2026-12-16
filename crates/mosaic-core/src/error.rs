use serde::Serialize;

pub type Result<T> = std::result::Result<T, Error>;

/// Every failure a front end (app, CLI, MCP) can see. `code()` is stable and machine-readable.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("not found: {0}")]
    NotFound(String),
    #[error("already exists: {0}")]
    AlreadyExists(String),
    #[error("file changed since it was read: {path} (current hash {current_hash})")]
    Conflict { path: String, current_hash: String },
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("not a text file: {0}")]
    NotText(String),
    #[error("{0}")]
    Invalid(String),
    #[error("{message}")]
    Planner { code: ErrorCode, message: String },
    /// Refused by the vault's agent permissions (a read-only or hidden folder).
    #[error("not allowed: {0}")]
    Denied(String),
    /// The app's request was made for a vault activation that is no longer the open one.
    #[error("The vault changed. Try again.")]
    StaleSession,
    /// No vault is open (the app before one is chosen, the CLI or MCP server without one).
    #[error("{0}")]
    NoVault(String),
    /// Something outside Mosaic that the request needs is missing, such as Claude Code.
    #[error("{0}")]
    Unavailable(String),
    #[error("io error on {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
}

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Error::NotFound(_) => "not_found",
            Error::AlreadyExists(_) => "already_exists",
            Error::Conflict { .. } => "conflict",
            Error::InvalidPath(_) => "invalid_path",
            Error::NotText(_) => "not_text",
            Error::Invalid(_) => "invalid",
            Error::Denied(_) => "denied",
            Error::StaleSession => "stale_session",
            Error::NoVault(_) => "no_vault",
            Error::Unavailable(_) => "unavailable",
            Error::Planner { code, .. } => code.as_str(),
            Error::Io { .. } => "io",
        }
    }

    /// "No vault is open", for the app's commands.
    pub fn no_vault() -> Self {
        Error::NoVault("no vault is open".into())
    }

    pub(crate) fn io(path: impl Into<String>, source: std::io::Error) -> Self {
        let path = path.into();
        match source.kind() {
            std::io::ErrorKind::NotFound => Error::NotFound(path),
            std::io::ErrorKind::AlreadyExists => Error::AlreadyExists(path),
            _ => Error::Io { path, source },
        }
    }
}

impl Serialize for Error {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = s.serialize_struct("Error", 3)?;
        st.serialize_field("code", self.code())?;
        st.serialize_field("message", &self.to_string())?;
        let hash = match self {
            Error::Conflict { current_hash, .. } => Some(current_hash.as_str()),
            _ => None,
        };
        st.serialize_field("current_hash", &hash)?;
        st.end()
    }
}

/// Every `code` an [`Error`] can carry, plus `vault_changed`, which the MCP server returns once
/// after the app switched vaults. Front ends can only compare against real codes (the TypeScript
/// bindings get a string-literal union). Shared with `fixtures/contract.json`.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NotFound,
    AlreadyExists,
    Conflict,
    InvalidPath,
    NotText,
    Invalid,
    Denied,
    StaleSession,
    NoVault,
    Unavailable,
    Io,
    PlannerCorrupt,
    PlannerNewerSchema,
    PlannerUnavailable,
    VaultChanged,
}

impl ErrorCode {
    pub const ALL: [ErrorCode; 15] = [
        ErrorCode::NotFound,
        ErrorCode::AlreadyExists,
        ErrorCode::Conflict,
        ErrorCode::InvalidPath,
        ErrorCode::NotText,
        ErrorCode::Invalid,
        ErrorCode::Denied,
        ErrorCode::StaleSession,
        ErrorCode::NoVault,
        ErrorCode::Unavailable,
        ErrorCode::Io,
        ErrorCode::PlannerCorrupt,
        ErrorCode::PlannerNewerSchema,
        ErrorCode::PlannerUnavailable,
        ErrorCode::VaultChanged,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::NotFound => "not_found",
            ErrorCode::AlreadyExists => "already_exists",
            ErrorCode::Conflict => "conflict",
            ErrorCode::InvalidPath => "invalid_path",
            ErrorCode::NotText => "not_text",
            ErrorCode::Invalid => "invalid",
            ErrorCode::Denied => "denied",
            ErrorCode::StaleSession => "stale_session",
            ErrorCode::NoVault => "no_vault",
            ErrorCode::Unavailable => "unavailable",
            ErrorCode::Io => "io",
            ErrorCode::PlannerCorrupt => "planner_corrupt",
            ErrorCode::PlannerNewerSchema => "planner_newer_schema",
            ErrorCode::PlannerUnavailable => "planner_unavailable",
            ErrorCode::VaultChanged => "vault_changed",
        }
    }
}

/// The shape `Error` serializes to, for the app's TypeScript bindings.
#[cfg(feature = "specta")]
#[derive(Serialize, specta::Type)]
#[serde(rename = "Error")]
#[allow(dead_code)]
struct ErrorShape {
    code: ErrorCode,
    message: String,
    current_hash: Option<String>,
}

#[cfg(feature = "specta")]
impl specta::Type for Error {
    fn definition(types: &mut specta::Types) -> specta::datatype::DataType {
        ErrorShape::definition(types)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_error_code_is_listed_and_named_as_it_serializes() {
        let listed: Vec<&str> = ErrorCode::ALL.iter().map(|c| c.as_str()).collect();
        for code in ErrorCode::ALL {
            assert_eq!(serde_json::to_value(code).unwrap(), code.as_str());
        }
        let errors = [
            Error::NotFound("a".into()),
            Error::AlreadyExists("a".into()),
            Error::Conflict {
                path: "a".into(),
                current_hash: "h".into(),
            },
            Error::InvalidPath("a".into()),
            Error::NotText("a".into()),
            Error::Invalid("a".into()),
            Error::Denied("a".into()),
            Error::StaleSession,
            Error::no_vault(),
            Error::Unavailable("Claude Code isn't installed".into()),
            Error::Io {
                path: "a".into(),
                source: std::io::Error::other("x"),
            },
        ];
        for error in &errors {
            assert!(
                listed.contains(&error.code()),
                "{} isn't listed",
                error.code()
            );
        }
        assert_eq!(
            serde_json::to_value(Error::no_vault()).unwrap()["code"],
            "no_vault"
        );
        // The shared fixture lists the same codes, so the browser mock can check its own.
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../fixtures/contract.json")).unwrap();
        let shared: Vec<&str> = fixture["error_codes"]
            .as_array()
            .expect("fixtures/contract.json lists error_codes")
            .iter()
            .map(|c| c.as_str().unwrap())
            .collect();
        assert_eq!(shared, listed);
    }
}
