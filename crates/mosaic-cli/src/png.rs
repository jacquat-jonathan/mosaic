//! SVG → PNG for the `render` command and MCP tool (resvg: pure Rust, offline, macOS system fonts).

use anyhow::{Context, Result};
use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg::{self, fontdb};
use std::sync::OnceLock;

/// Largest side of a rendered image, in pixels (keeps agent images and memory reasonable).
const MAX_SIDE: f32 = 4096.0;

/// System fonts, loaded once per process (scanning them takes a moment, so the resolver loads
/// them the first time text needs a font).
fn fonts() -> &'static usvg::FontdbResolver {
    static FONTS: OnceLock<usvg::FontdbResolver> = OnceLock::new();
    FONTS.get_or_init(|| {
        usvg::FontdbResolver::new(|| {
            let mut db = fontdb::Database::new();
            db.load_system_fonts();
            db.set_sans_serif_family("Helvetica");
            db
        })
    })
}

/// Embedded (`data:`) images are drawn; an `<image>` whose href names a file or URL is not, so a
/// drawing can never pull in a file from disk.
fn image_resolver() -> usvg::ImageHrefResolver<'static> {
    usvg::ImageHrefResolver {
        resolve_data: usvg::ImageHrefResolver::default_data_resolver(),
        resolve_string: Box::new(|_, _, _| None),
    }
}

/// Renders SVG markup to PNG bytes at `scale` (2 = sharp on Retina screens), capped at 4096 px.
pub fn svg_to_png(svg: &str, scale: f32) -> Result<Vec<u8>> {
    let opt = usvg::Options {
        font_family: "Helvetica".into(),
        ..usvg::Options::default()
    };
    let resolvers = usvg::Resolvers {
        image_href: image_resolver(),
        font: fonts(),
    };
    let tree =
        usvg::Tree::from_str(svg, &opt, &resolvers).context("the drawing isn't valid SVG")?;
    let size = tree.size();
    let s = scale.min(MAX_SIDE / size.width().max(size.height()));
    let (w, h) = (
        (size.width() * s).ceil() as u32,
        (size.height() * s).ceil() as u32,
    );
    let mut pixmap =
        Pixmap::new(w.max(1), h.max(1)).context("the drawing is too large to render")?;
    resvg::render(&tree, Transform::from_scale(s, s), &mut pixmap.as_mut());
    pixmap.encode_png().context("couldn't encode the PNG")
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;

    fn tree_with_image(href: &str) -> usvg::Tree {
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="4" height="4"><image width="4" height="4" xlink:href="{href}"/></svg>"#
        );
        let resolvers = usvg::Resolvers {
            image_href: image_resolver(),
            ..usvg::Resolvers::default()
        };
        usvg::Tree::from_str(&svg, &usvg::Options::default(), &resolvers).unwrap()
    }

    #[test]
    fn images_from_disk_are_not_drawn_but_embedded_ones_are() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("secret.png");
        let mut pixel = Pixmap::new(1, 1).unwrap();
        pixel.fill(resvg::tiny_skia::Color::BLACK);
        let bytes = pixel.encode_png().unwrap();
        std::fs::write(&file, &bytes).unwrap();

        let path = file.to_str().unwrap();
        assert!(tree_with_image(path).root().children().is_empty());
        let url = format!("file://{path}");
        assert!(tree_with_image(&url).root().children().is_empty());

        let data = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&bytes)
        );
        assert_eq!(tree_with_image(&data).root().children().len(), 1);
    }
}
