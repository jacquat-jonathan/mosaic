//! Time zones as Outlook names them (Windows names) and as Mosaic does (IANA names).
//!
//! Outlook keeps an event's zone as a Windows name (`W. Europe Standard Time`) and shares one
//! Windows name among several IANA zones (Berlin, Zurich, Rome...). Mosaic writes the IANA name it
//! used into the `MosaicTimeZone` extended property, and reads it back when its Windows name is
//! still the event's; otherwise it maps the Windows name with CLDR's table. Two IANA zones with
//! the same Windows name count as the same zone.

use chrono_tz::Tz;

/// Outlook's own name for UTC in some answers.
const OUTLOOK_UTC: &str = "tzone://Microsoft/Utc";

/// The Windows name of an IANA zone, or the IANA name itself when CLDR has none (Outlook is
/// believed to take IANA names as well; assumption A16).
pub fn windows_name(iana: &str) -> String {
    if iana == "UTC" || iana == "Etc/UTC" {
        return "UTC".to_string();
    }
    localzone::iana_to_win_zone(iana)
        .map(|(windows, _)| windows.to_string())
        .unwrap_or_else(|| iana.to_string())
}

/// The IANA zone a zone name Outlook sent stands for: a Windows name through CLDR, an IANA name
/// as it is, Outlook's UTC marker as `UTC`. `None`: a custom or unknown zone.
pub fn iana_of(name: &str) -> Option<String> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    if name == OUTLOOK_UTC || name.eq_ignore_ascii_case("UTC") {
        return Some("UTC".to_string());
    }
    if let Some(iana) = localzone::win_zone_to_iana(name, None) {
        return Some(iana.to_string());
    }
    name.parse::<Tz>().ok().map(|_| name.to_string())
}

/// The zone of an event as Mosaic reads it: the IANA name Mosaic wrote when it still belongs to
/// the event's Windows zone, else the Windows zone mapped. `None`: a custom or unknown zone.
pub fn read_zone(original: Option<&str>, written: Option<&str>) -> Option<String> {
    let original = original.map(str::trim).filter(|name| !name.is_empty());
    if let Some(written) = written.filter(|zone| zone.parse::<Tz>().is_ok()) {
        match original {
            Some(original) if same_zone(&windows_name(written), original) => {
                return Some(written.to_string());
            }
            None => return Some(written.to_string()),
            _ => {}
        }
    }
    iana_of(original?)
}

/// Whether two zone names (Windows or IANA, in any mix) are one zone for Outlook: the same
/// Windows name once mapped.
pub fn same_zone(a: &str, b: &str) -> bool {
    let windows = |name: &str| -> String {
        match iana_of(name) {
            Some(iana) => windows_name(&iana),
            None => name.to_string(),
        }
    };
    a == b || windows(a) == windows(b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_and_iana_names_map_both_ways() {
        assert_eq!(windows_name("Europe/Zurich"), "W. Europe Standard Time");
        assert_eq!(windows_name("Europe/Berlin"), "W. Europe Standard Time");
        assert_eq!(windows_name("UTC"), "UTC");
        assert_eq!(
            iana_of("W. Europe Standard Time").as_deref(),
            Some("Europe/Berlin")
        );
        assert_eq!(iana_of(OUTLOOK_UTC).as_deref(), Some("UTC"));
        assert_eq!(iana_of("Europe/Lisbon").as_deref(), Some("Europe/Lisbon"));
        assert_eq!(iana_of("Customized Time Zone"), None);
        assert_eq!(iana_of(""), None);
    }

    #[test]
    fn the_zone_mosaic_wrote_wins_while_outlook_keeps_its_windows_zone() {
        let zurich = Some("Europe/Zurich");
        assert_eq!(
            read_zone(Some("W. Europe Standard Time"), zurich).as_deref(),
            Some("Europe/Zurich")
        );
        // Changed in Outlook to another Windows zone: Outlook's zone counts.
        assert_eq!(
            read_zone(Some("GMT Standard Time"), zurich).as_deref(),
            Some("Europe/London")
        );
        assert_eq!(
            read_zone(Some("W. Europe Standard Time"), None).as_deref(),
            Some("Europe/Berlin")
        );
        assert_eq!(read_zone(Some("Customized Time Zone"), None), None);
        assert!(same_zone("Europe/Zurich", "W. Europe Standard Time"));
        assert!(same_zone("Europe/Zurich", "Europe/Berlin"));
        assert!(!same_zone("Europe/Zurich", "Europe/London"));
    }
}
