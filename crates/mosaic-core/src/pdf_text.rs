//! Text of PDF files, for the search index. Extraction is bounded so a large or damaged PDF never
//! stalls indexing: files above [`MAX_PDF_BYTES`] are skipped, and reading stops after
//! [`MAX_PAGES`] pages, [`MAX_TEXT_BYTES`] of text or [`TIME_LIMIT`]. A PDF without a text layer (a
//! scan) gives no text: it stays findable by name only. Pages are separated by [`PAGE_BREAK`], so a
//! position in the text tells its page ([`page_at`]).
//!
//! Built on `pdf-extract` (MIT, on `lopdf`): pure Rust, no system library.

use std::sync::mpsc;
use std::time::{Duration, Instant};

/// PDFs larger than this are listed but their text isn't read.
pub const MAX_PDF_BYTES: u64 = 64 * 1024 * 1024;
/// Text kept per PDF.
pub const MAX_TEXT_BYTES: usize = 1024 * 1024;
/// Pages read per PDF.
pub const MAX_PAGES: u32 = 2000;
/// Time spent reading one PDF; what was read by then is kept.
pub const TIME_LIMIT: Duration = Duration::from_secs(3);
/// Separates pages in the extracted text (form feed, which the search tokenizer skips).
pub const PAGE_BREAK: char = '\u{000C}';

/// The page (from 1) that byte offset `at` of extracted text is on.
pub fn page_at(text: &str, at: usize) -> u32 {
    let at = at.min(text.len());
    let mut end = at;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].matches(PAGE_BREAK).count() as u32 + 1
}

/// The text of a PDF, pages separated by [`PAGE_BREAK`], within the limits above. Empty for a
/// PDF with no text layer or one that can't be read. Runs on a worker thread: if a page takes too
/// long, this returns what was read before it once the time is up.
pub fn extract(bytes: Vec<u8>) -> String {
    extract_within(bytes, TIME_LIMIT)
}

fn extract_within(bytes: Vec<u8>, limit: Duration) -> String {
    let deadline = Instant::now() + limit;
    let (tx, rx) = mpsc::channel::<String>();
    let worker = std::thread::Builder::new()
        .name("pdf-text".into())
        .spawn(move || {
            crate::diag::contain_panics(|| read_pages(&bytes, deadline, &tx));
        });
    if worker.is_err() {
        return String::new();
    }
    // Pages arrive one by one, so a page that never ends costs only itself.
    let mut text = String::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left + Duration::from_millis(50)) {
            Ok(page) => {
                if !text.is_empty() {
                    text.push(PAGE_BREAK);
                }
                text.push_str(&page);
            }
            Err(_) => break,
        }
    }
    cap(&mut text, MAX_TEXT_BYTES);
    text
}

/// Sends each page's text (trimmed, possibly empty) until the end, a limit or the deadline.
fn read_pages(bytes: &[u8], deadline: Instant, out: &mpsc::Sender<String>) {
    use pdf_extract::{Document, PlainTextOutput, output_doc_page};
    let Ok(mut doc) = Document::load_mem(bytes) else {
        return;
    };
    // Many PDFs are "encrypted" with an empty password, only to restrict printing or copying.
    if doc.is_encrypted() && doc.decrypt("").is_err() {
        return;
    }
    let pages: Vec<u32> = doc.get_pages().keys().copied().collect();
    let mut total = 0;
    for number in pages.into_iter().take(MAX_PAGES as usize) {
        if Instant::now() >= deadline || total >= MAX_TEXT_BYTES {
            return;
        }
        let mut page = String::new();
        // A page the parser can't handle (it panics on some malformed input) is left empty.
        let read = crate::diag::contain_panics(|| {
            let mut output = PlainTextOutput::new(&mut page);
            output_doc_page(&doc, &mut output, number).is_ok()
        });
        if read != Some(true) {
            page.clear();
        }
        let page = tidy(&page);
        total += page.len() + 1;
        if out.send(page).is_err() {
            return;
        }
    }
}

/// Trims each line and drops blank runs, and removes page breaks the PDF itself held.
fn tidy(page: &str) -> String {
    let mut out = String::with_capacity(page.len());
    for line in page.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.extend(line.chars().filter(|&c| c != PAGE_BREAK));
    }
    out
}

fn cap(text: &mut String, max: usize) {
    if text.len() > max {
        let mut end = max;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
}

/// Builds small PDFs with one text line per page (Helvetica, WinAnsi), for tests.
#[cfg(any(test, feature = "test-support"))]
pub fn sample_pdf(pages: &[&str]) -> Vec<u8> {
    let mut objects: Vec<String> = Vec::new();
    let n = pages.len();
    // 1 catalog, 2 pages, 3 font, then per page: page object and its content stream.
    objects.push("<< /Type /Catalog /Pages 2 0 R >>".into());
    let kids: Vec<String> = (0..n).map(|i| format!("{} 0 R", 4 + 2 * i)).collect();
    objects.push(format!(
        "<< /Type /Pages /Kids [{}] /Count {n} >>",
        kids.join(" ")
    ));
    objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into());
    for (i, text) in pages.iter().enumerate() {
        let escaped = text
            .replace('\\', "\\\\")
            .replace('(', "\\(")
            .replace(')', "\\)");
        let stream = if text.is_empty() {
            String::new()
        } else {
            format!("BT /F1 12 Tf 40 700 Td ({escaped}) Tj ET")
        };
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {} 0 R /Resources << /Font << /F1 3 0 R >> >> >>",
            5 + 2 * i
        ));
        objects.push(format!(
            "<< /Length {} >>\nstream\n{stream}\nendstream",
            stream.len()
        ));
    }
    let mut pdf = String::from("%PDF-1.4\n");
    let mut offsets = Vec::new();
    for (i, body) in objects.iter().enumerate() {
        offsets.push(pdf.len());
        pdf.push_str(&format!("{} 0 obj\n{body}\nendobj\n", i + 1));
    }
    let xref = pdf.len();
    pdf.push_str(&format!(
        "xref\n0 {}\n0000000000 65535 f \n",
        objects.len() + 1
    ));
    for o in offsets {
        pdf.push_str(&format!("{o:010} 00000 n \n"));
    }
    pdf.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
        objects.len() + 1
    ));
    pdf.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_each_page_in_order() {
        let text = extract(sample_pdf(&[
            "Mitochondria are organelles",
            "Ribosomes make proteins",
        ]));
        let pages: Vec<&str> = text.split(PAGE_BREAK).collect();
        assert_eq!(pages.len(), 2, "{text:?}");
        assert!(pages[0].contains("Mitochondria are organelles"), "{text:?}");
        assert!(pages[1].contains("Ribosomes make proteins"), "{text:?}");
        let at = text.find("Ribosomes").unwrap();
        assert_eq!(page_at(&text, at), 2);
        assert_eq!(page_at(&text, 0), 1);
    }

    #[test]
    fn a_pdf_without_text_gives_empty_pages() {
        // A scan: pages, but no text layer.
        let text = extract(sample_pdf(&["", ""]));
        assert!(text.chars().all(|c| c == PAGE_BREAK), "{text:?}");
    }

    #[test]
    fn damaged_or_foreign_bytes_give_no_text() {
        assert_eq!(extract(b"not a pdf at all".to_vec()), "");
        assert_eq!(extract(Vec::new()), "");
        let mut cut = sample_pdf(&["Some text here"]);
        cut.truncate(cut.len() / 2);
        // Whatever lopdf recovers, this returns instead of failing or hanging.
        let _ = extract(cut);
    }

    #[test]
    fn stops_at_the_deadline() {
        let pages: Vec<String> = (0..50).map(|i| format!("Page number {i}")).collect();
        let refs: Vec<&str> = pages.iter().map(String::as_str).collect();
        let start = Instant::now();
        let text = extract_within(sample_pdf(&refs), Duration::ZERO);
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(text.matches(PAGE_BREAK).count() < 49, "{text:?}");
    }

    #[test]
    fn text_is_capped() {
        let mut text = "é".repeat(10);
        cap(&mut text, 5);
        assert_eq!(text, "éé");
    }

    #[test]
    fn page_at_never_splits_a_character() {
        let text = format!("é{PAGE_BREAK}è");
        assert_eq!(page_at(&text, 1), 1);
        assert_eq!(page_at(&text, 3), 2);
        assert_eq!(page_at(&text, 99), 2);
    }
}
