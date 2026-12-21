use serde::Serialize;
use std::path::Path;

/// What a file is, decided by extension. Front ends pick a viewer from this; AI tools use it to know
/// how to read and write the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum FileKind {
    Markdown,
    Canvas,
    Excalidraw,
    Html,
    Image,
    Pdf,
    // Played by the app's media viewer (see `MEDIA`).
    Audio,
    Video,
    Csv,
    Json,
    Yaml,
    Graphviz,
    Code,
    Text,
    Other,
}

/// The audio and video files Mosaic plays, by extension, with the `Content-Type` they are served
/// with: the one table both `FileKind::of` and the asset protocol read. WebKit's media player is
/// picky about types, so these are the ones it recognises, never a guess from the bytes. The UI's
/// `kinds.ts` repeats it (a test checks they match).
pub const MEDIA: &[(&str, FileKind, &str)] = &[
    ("mp3", FileKind::Audio, "audio/mpeg"),
    ("m4a", FileKind::Audio, "audio/mp4"),
    ("aac", FileKind::Audio, "audio/aac"),
    ("wav", FileKind::Audio, "audio/wav"),
    ("aif", FileKind::Audio, "audio/aiff"),
    ("aiff", FileKind::Audio, "audio/aiff"),
    ("flac", FileKind::Audio, "audio/flac"),
    ("ogg", FileKind::Audio, "audio/ogg"),
    ("oga", FileKind::Audio, "audio/ogg"),
    ("opus", FileKind::Audio, "audio/ogg"),
    ("mp4", FileKind::Video, "video/mp4"),
    ("m4v", FileKind::Video, "video/x-m4v"),
    ("mov", FileKind::Video, "video/quicktime"),
    ("webm", FileKind::Video, "video/webm"),
];

/// The lowercase extension of `path`'s file name ("" when it has none).
fn extension(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default()
}

/// The `Content-Type` of an audio or video file Mosaic plays, from its extension.
pub fn media_type(path: &str) -> Option<&'static str> {
    let ext = extension(path);
    MEDIA
        .iter()
        .find(|(e, ..)| *e == ext)
        .map(|(.., mime)| *mime)
}

impl FileKind {
    pub fn of(path: &Path) -> Self {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if name.ends_with(".vl.json") {
            return FileKind::Json;
        }
        let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
        if let Some((_, kind, _)) = MEDIA.iter().find(|(e, ..)| *e == ext) {
            return *kind;
        }
        match ext {
            "md" | "markdown" => FileKind::Markdown,
            "canvas" => FileKind::Canvas,
            "excalidraw" => FileKind::Excalidraw,
            "html" | "htm" => FileKind::Html,
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "avif" => FileKind::Image,
            "pdf" => FileKind::Pdf,
            "csv" | "tsv" => FileKind::Csv,
            "json" => FileKind::Json,
            "yaml" | "yml" => FileKind::Yaml,
            "dot" | "gv" => FileKind::Graphviz,
            "txt" | "log" => FileKind::Text,
            "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" | "py" | "rs" | "swift" | "kt" | "kts"
            | "java" | "go" | "rb" | "c" | "h" | "cpp" | "hpp" | "cs" | "css" | "scss" | "sh"
            | "zsh" | "bash" | "sql" | "toml" | "xml" | "php" | "lua" | "r" | "m" | "mm"
            | "gradle" | "ini" | "env" => FileKind::Code,
            _ => FileKind::Other,
        }
    }

    /// Whether the file is stored as UTF-8 text that editors (and AI edit tools) may rewrite.
    pub fn is_text(self) -> bool {
        !matches!(
            self,
            FileKind::Image | FileKind::Pdf | FileKind::Audio | FileKind::Video | FileKind::Other
        )
    }

    /// Audio or video, which Mosaic plays and never reads whole (see `Vault::read`).
    pub fn is_media(self) -> bool {
        matches!(self, FileKind::Audio | FileKind::Video)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_by_extension() {
        assert_eq!(FileKind::of(Path::new("a/Note.MD")), FileKind::Markdown);
        assert_eq!(FileKind::of(Path::new("b.canvas")), FileKind::Canvas);
        assert_eq!(FileKind::of(Path::new("chart.vl.json")), FileKind::Json);
        assert_eq!(FileKind::of(Path::new("x.png")), FileKind::Image);
        assert_eq!(FileKind::of(Path::new("Makefile")), FileKind::Other);
        assert!(FileKind::Csv.is_text());
        assert!(!FileKind::Pdf.is_text());
    }

    #[test]
    fn audio_and_video_have_a_kind_and_a_type_webkit_plays() {
        assert_eq!(FileKind::of(Path::new("Voice memo.M4A")), FileKind::Audio);
        assert_eq!(FileKind::of(Path::new("a/clip.mov")), FileKind::Video);
        for (ext, kind, mime) in MEDIA {
            assert_eq!(FileKind::of(Path::new(&format!("x.{ext}"))), *kind);
            assert!(kind.is_media() && !kind.is_text());
            let top = if *kind == FileKind::Audio {
                "audio/"
            } else {
                "video/"
            };
            assert!(mime.starts_with(top), "{ext}: {mime}");
        }
        assert_eq!(media_type("Music/Song.FLAC"), Some("audio/flac"));
        assert_eq!(media_type("dir.mp4/notes"), None);
        assert_eq!(media_type("clip.mkv"), None);
        assert_eq!(media_type("mp3"), None);
    }
}
