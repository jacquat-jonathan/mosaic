//! WebDAV XML for CalDAV: the request bodies Mosaic sends and a reader for multistatus answers.
//! Names are matched by namespace, whatever prefix a server uses. Documents with a DTD are
//! refused (the parser's default), so no entity is ever expanded.

use std::collections::HashMap;

pub(super) const DAV: &str = "DAV:";
pub(super) const CALDAV: &str = "urn:ietf:params:xml:ns:caldav";
pub(super) const CALENDAR_SERVER: &str = "http://calendarserver.org/ns/";
pub(super) const APPLE_ICAL: &str = "http://apple.com/ns/ical/";

/// Far more elements than the largest answer Mosaic accepts could hold usefully.
const MAX_NODES: u32 = 2_000_000;

pub(super) const PRINCIPAL_PROPFIND: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>"#;

pub(super) const HOME_PROPFIND: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/><c:calendar-user-address-set/><d:displayname/></d:prop></d:propfind>"#;

pub(super) const CALENDARS_PROPFIND: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:prop><d:resourcetype/><d:displayname/><a:calendar-color/><c:supported-calendar-component-set/><d:current-user-privilege-set/></d:prop></d:propfind>"#;

pub(super) const LISTING_PROPFIND: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:s="http://calendarserver.org/ns/"><d:prop><d:resourcetype/><d:getetag/><s:getctag/></d:prop></d:propfind>"#;

pub(super) const CTAG_PROPFIND: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:s="http://calendarserver.org/ns/"><d:prop><s:getctag/></d:prop></d:propfind>"#;

/// Text as XML character data.
pub(super) fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

pub(super) fn sync_collection(token: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<d:sync-collection xmlns:d="DAV:"><d:sync-token>{}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>"#,
        escape(token)
    )
}

pub(super) fn multiget(paths: &[String]) -> String {
    let hrefs: String = paths
        .iter()
        .map(|path| format!("<d:href>{}</d:href>", escape(path)))
        .collect();
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop>{hrefs}</c:calendar-multiget>"#
    )
}

/// Finds the events with this UID, wherever the server keeps them.
pub(super) fn uid_query(uid: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:prop-filter name="UID"><c:text-match collation="i;octet">{}</c:text-match></c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>"#,
        escape(uid)
    )
}

/// One property of a resource.
#[derive(Debug, Default, Clone)]
pub(super) struct Prop {
    /// The element's own text (character data and CDATA).
    pub text: String,
    /// The `DAV:href` elements inside it.
    pub hrefs: Vec<String>,
    /// The elements inside it, by namespace and name.
    pub names: Vec<(String, String)>,
    /// The `name` attributes of the `comp` elements inside it.
    pub components: Vec<String>,
}

impl Prop {
    pub(super) fn has(&self, namespace: &str, name: &str) -> bool {
        self.names
            .iter()
            .any(|(ns, local)| ns == namespace && local == name)
    }
}

#[derive(Debug, Default, Clone)]
pub(super) struct DavResponse {
    pub href: String,
    /// The status of the response as a whole, when it has one (a removed or failed member).
    pub status: Option<u16>,
    /// The properties the server returned successfully.
    pub props: HashMap<(String, String), Prop>,
}

impl DavResponse {
    pub(super) fn prop(&self, namespace: &str, name: &str) -> Option<&Prop> {
        self.props.get(&(namespace.to_string(), name.to_string()))
    }

    pub(super) fn text(&self, namespace: &str, name: &str) -> Option<&str> {
        self.prop(namespace, name)
            .map(|prop| prop.text.trim())
            .filter(|text| !text.is_empty())
    }
}

#[derive(Debug, Default, Clone)]
pub(super) struct MultiStatus {
    pub responses: Vec<DavResponse>,
    pub sync_token: Option<String>,
}

fn options<'input>() -> roxmltree::ParsingOptions<'input> {
    roxmltree::ParsingOptions {
        allow_dtd: false,
        nodes_limit: MAX_NODES,
        ..roxmltree::ParsingOptions::default()
    }
}

/// An answer's body as XML, read the one way every answer is: no document type (so no
/// entities of the sender's making, none read from elsewhere), and no more nodes than the
/// largest answer Mosaic accepts could honestly hold.
pub(super) fn document(body: &str) -> Result<roxmltree::Document<'_>, roxmltree::Error> {
    roxmltree::Document::parse_with_options(body, options())
}

fn is(node: roxmltree::Node<'_, '_>, namespace: &str, name: &str) -> bool {
    node.is_element()
        && node.tag_name().name() == name
        && node.tag_name().namespace() == Some(namespace)
}

fn own_text(node: roxmltree::Node<'_, '_>) -> String {
    node.children()
        .filter(|child| child.is_text())
        .filter_map(|child| child.text())
        .collect()
}

/// `HTTP/1.1 404 Not Found` → 404.
fn status_code(line: &str) -> Option<u16> {
    line.split_whitespace().nth(1)?.parse().ok()
}

/// Reads a `DAV:multistatus` document. Anything else, or a document that is cut short, is an
/// error: an answer that can't be read completely says nothing.
pub(super) fn multistatus(body: &str) -> Result<MultiStatus, String> {
    let document = document(body).map_err(|_| "the answer is not complete XML".to_string())?;
    let root = document.root_element();
    if !is(root, DAV, "multistatus") {
        return Err("the answer is not a WebDAV multistatus".into());
    }
    let mut result = MultiStatus::default();
    for child in root.children().filter(|child| child.is_element()) {
        if is(child, DAV, "sync-token") {
            let token = own_text(child).trim().to_string();
            result.sync_token = (!token.is_empty()).then_some(token);
            continue;
        }
        if !is(child, DAV, "response") {
            continue;
        }
        let mut response = DavResponse::default();
        let mut has_href = false;
        for part in child.children().filter(|part| part.is_element()) {
            if is(part, DAV, "href") {
                if !has_href {
                    response.href = own_text(part).trim().to_string();
                    has_href = true;
                }
            } else if is(part, DAV, "status") {
                response.status = status_code(&own_text(part));
            } else if is(part, DAV, "propstat") {
                let status = part
                    .children()
                    .find(|node| is(*node, DAV, "status"))
                    .and_then(|node| status_code(&own_text(node)));
                if status.is_some_and(|status| !(200..300).contains(&status)) {
                    continue;
                }
                for prop in part
                    .children()
                    .filter(|node| is(*node, DAV, "prop"))
                    .flat_map(|node| node.children())
                    .filter(|node| node.is_element())
                {
                    let mut value = Prop {
                        text: own_text(prop),
                        ..Prop::default()
                    };
                    for inner in prop.descendants().skip(1).filter(|node| node.is_element()) {
                        if is(inner, DAV, "href") {
                            value.hrefs.push(own_text(inner).trim().to_string());
                        }
                        if inner.tag_name().name() == "comp"
                            && let Some(name) = inner.attribute("name")
                        {
                            value.components.push(name.to_ascii_uppercase());
                        }
                        value.names.push((
                            inner.tag_name().namespace().unwrap_or_default().to_string(),
                            inner.tag_name().name().to_string(),
                        ));
                    }
                    response.props.insert(
                        (
                            prop.tag_name().namespace().unwrap_or_default().to_string(),
                            prop.tag_name().name().to_string(),
                        ),
                        value,
                    );
                }
            }
        }
        if !has_href || response.href.is_empty() {
            return Err("an entry of the answer names no resource".into());
        }
        result.responses.push(response);
    }
    Ok(result)
}

/// The `DAV:href` inside the precondition `name` of a `DAV:error` body, if the body is one. A
/// server names the event that is in the way of a new one like this (`no-uid-conflict`).
pub(super) fn error_href(body: &str, namespace: &str, name: &str) -> Option<String> {
    let document = document(body).ok()?;
    document
        .descendants()
        .find(|node| is(*node, namespace, name))?
        .descendants()
        .find(|node| is(*node, DAV, "href"))
        .map(|node| own_text(node).trim().to_string())
        .filter(|href| !href.is_empty())
}

/// Whether a `DAV:error` body names the precondition `name`.
pub(super) fn error_names(body: &str, namespace: &str, name: &str) -> bool {
    document(body)
        .is_ok_and(|document| document.descendants().any(|node| is(node, namespace, name)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_matched_by_namespace_whatever_the_prefix() {
        let body = r#"<?xml version="1.0"?>
<multistatus xmlns="DAV:" xmlns:CAL="urn:ietf:params:xml:ns:caldav">
  <response><href>/cal/a.ics</href>
    <propstat><prop><getetag>"1"</getetag><CAL:calendar-data><![CDATA[BEGIN:VCALENDAR
END:VCALENDAR]]></CAL:calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat>
    <propstat><prop><displayname/></prop><status>HTTP/1.1 404 Not Found</status></propstat>
  </response>
  <response><href>/cal/b.ics</href><status>HTTP/1.1 404 Not Found</status></response>
  <sync-token>http://example.test/sync/7</sync-token>
</multistatus>"#;
        let parsed = multistatus(body).unwrap();
        assert_eq!(
            parsed.sync_token.as_deref(),
            Some("http://example.test/sync/7")
        );
        assert_eq!(parsed.responses.len(), 2);
        assert_eq!(parsed.responses[0].text(DAV, "getetag"), Some("\"1\""));
        assert!(
            parsed.responses[0]
                .text(CALDAV, "calendar-data")
                .unwrap()
                .starts_with("BEGIN:VCALENDAR")
        );
        assert!(parsed.responses[0].prop(DAV, "displayname").is_none());
        assert_eq!(parsed.responses[1].status, Some(404));
        // A lookalike in another namespace is not a multistatus.
        assert!(multistatus(r#"<multistatus xmlns="urn:other"/>"#).is_err());
    }

    #[test]
    fn a_cut_off_answer_and_entity_tricks_are_refused() {
        let cut = r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/cal/a.ics</d:href>"#;
        assert!(multistatus(cut).is_err());
        let bomb = r#"<?xml version="1.0"?>
<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]>
<d:multistatus xmlns:d="DAV:"><d:response><d:href>&lol2;</d:href></d:response></d:multistatus>"#;
        assert!(multistatus(bomb).is_err());
        let external = r#"<?xml version="1.0"?>
<!DOCTYPE d [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<d:multistatus xmlns:d="DAV:"><d:response><d:href>&xxe;</d:href></d:response></d:multistatus>"#;
        assert!(multistatus(external).is_err());
        // The same for every other body that is read as XML: a refusal's precondition, and the
        // reason a server gives for one.
        let refusal = r#"<?xml version="1.0"?>
<!DOCTYPE d [<!ENTITY where "/cal/a.ics">]>
<d:error xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><c:no-uid-conflict><d:href>&where;</d:href></c:no-uid-conflict></d:error>"#;
        assert_eq!(error_href(refusal, CALDAV, "no-uid-conflict"), None);
        assert!(!error_names(refusal, CALDAV, "no-uid-conflict"));
        assert!(document(refusal).is_err());
        let plain = refusal
            .replace("&where;", "/cal/a.ics")
            .replace("<!DOCTYPE d [<!ENTITY where \"/cal/a.ics\">]>\n", "");
        assert_eq!(
            error_href(&plain, CALDAV, "no-uid-conflict").as_deref(),
            Some("/cal/a.ics")
        );
        let wide = format!(
            "<d:multistatus xmlns:d=\"DAV:\">{}</d:multistatus>",
            "<d:x/>".repeat(MAX_NODES as usize + 1)
        );
        assert!(document(&wide).is_err());
        assert!(
            multistatus(r#"<d:multistatus xmlns:d="DAV:"><d:response/></d:multistatus>"#).is_err()
        );
    }

    #[test]
    fn request_bodies_escape_what_they_carry() {
        let body = multiget(&["/cal/a&b<c>.ics".to_string()]);
        assert!(body.contains("<d:href>/cal/a&amp;b&lt;c&gt;.ics</d:href>"));
        assert!(roxmltree::Document::parse(&body).is_ok());
        assert!(roxmltree::Document::parse(&uid_query("a\"<&>")).is_ok());
        assert!(roxmltree::Document::parse(&sync_collection("t&1")).is_ok());
        assert_eq!(
            error_href(
                r#"<d:error xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><c:no-uid-conflict><d:href>/cal/other.ics</d:href></c:no-uid-conflict></d:error>"#,
                CALDAV,
                "no-uid-conflict"
            )
            .as_deref(),
            Some("/cal/other.ics")
        );
    }
}
