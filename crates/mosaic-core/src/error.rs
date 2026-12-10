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
    Planner { code: &'static str, message: String },
    /// Refused by the vault's agent permissions (a read-only or hidden folder).
    #[error("not allowed: {0}")]
    Denied(String),
    /// The app's request was made for a vault activation that is no longer the open one.
    #[error("The vault changed. Try again.")]
    StaleSession,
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
            Error::Planner { code, .. } => code,
            Error::Io { .. } => "io",
        }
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

/// The shape `Error` serializes to, for the app's TypeScript bindings.
#[cfg(feature = "specta")]
#[derive(Serialize, specta::Type)]
#[serde(rename = "Error")]
#[allow(dead_code)]
struct ErrorShape {
    code: String,
    message: String,
    current_hash: Option<String>,
}

#[cfg(feature = "specta")]
impl specta::Type for Error {
    fn definition(types: &mut specta::Types) -> specta::datatype::DataType {
        ErrorShape::definition(types)
    }
}
