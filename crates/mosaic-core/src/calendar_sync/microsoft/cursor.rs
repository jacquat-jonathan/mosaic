//! Where the last pass left a calendar: the delta link, the server time of the last change seen,
//! the calendar's fixed windows, and which series each occurrence id belongs to.
//!
//! The windows are fixed at a rebuild (a pass without a cursor): the delta covers
//! `[today − 90 days, today + 2 years]`, and a series' instances are listed up to
//! `today + 5 years`. When the delta window's end is less than a year ahead, the cursor is
//! dropped so that the next pass rebuilds: about once a year.

use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// The largest cursor that is stored with its occurrence map; beyond it the map is dropped and
/// the fallback finds the series of a removed occurrence.
pub const MAX_CURSOR_BYTES: usize = 4 * 1024 * 1024;

/// The calendar's windows from `today`: delta from, delta to, instance horizon.
pub fn windows(today: NaiveDate) -> (NaiveDate, NaiveDate, NaiveDate) {
    (
        today - Duration::days(90),
        today + Duration::days(730),
        today + Duration::days(1826),
    )
}

/// A cursor as stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cursor {
    pub v: u32,
    /// The delta link to follow next.
    pub delta: String,
    /// The server time from which the next "modified since" query starts.
    #[serde(with = "instant")]
    pub since: DateTime<Utc>,
    #[serde(with = "date")]
    pub from: NaiveDate,
    #[serde(with = "date")]
    pub to: NaiveDate,
    #[serde(with = "date")]
    pub horizon: NaiveDate,
    /// Occurrence id hashes and the index of their series in `series`, as hex records.
    #[serde(default)]
    pub occ: String,
    #[serde(default)]
    pub series: Vec<String>,
}

mod instant {
    use chrono::{DateTime, Utc};
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(
        value: &DateTime<Utc>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&value.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<DateTime<Utc>, D::Error> {
        let text = String::deserialize(deserializer)?;
        DateTime::parse_from_rfc3339(&text)
            .map(|value| value.with_timezone(&Utc))
            .map_err(serde::de::Error::custom)
    }
}

mod date {
    use chrono::NaiveDate;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(value: &NaiveDate, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&value.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<NaiveDate, D::Error> {
        let text = String::deserialize(deserializer)?;
        NaiveDate::parse_from_str(&text, "%Y-%m-%d").map_err(serde::de::Error::custom)
    }
}

/// A stable hash of an occurrence id.
pub fn occurrence_hash(id: &str) -> u64 {
    // FNV-1a: stable across builds and processes, unlike the standard hasher.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

impl Cursor {
    /// Reads a stored cursor. `None`: it can't be read (and the pass rebuilds).
    pub fn read(text: &str) -> Option<Self> {
        let cursor: Self = serde_json::from_str(text).ok()?;
        (cursor.v == 1 && cursor.from < cursor.to && cursor.to <= cursor.horizon).then_some(cursor)
    }

    /// Whether the delta window ends less than a year after `today`: time to rebuild.
    pub fn due_for_rebuild(&self, today: NaiveDate) -> bool {
        self.to < today + Duration::days(365)
    }

    /// The occurrence map: occurrence id hash → series id.
    pub fn occurrences(&self) -> HashMap<u64, String> {
        let mut map = HashMap::new();
        let bytes = self.occ.as_bytes();
        for record in bytes.chunks(24) {
            let Ok(record) = std::str::from_utf8(record) else {
                return HashMap::new();
            };
            let (Some(hash), Some(index)) = (
                record
                    .get(..16)
                    .and_then(|hex| u64::from_str_radix(hex, 16).ok()),
                record
                    .get(16..)
                    .and_then(|hex| u32::from_str_radix(hex, 16).ok()),
            ) else {
                return HashMap::new();
            };
            if let Some(series) = self.series.get(index as usize) {
                map.insert(hash, series.clone());
            }
        }
        map
    }

    /// Stores an occurrence map.
    pub fn set_occurrences(&mut self, map: &HashMap<u64, String>) {
        let mut series: Vec<String> = map.values().cloned().collect();
        series.sort();
        series.dedup();
        let index: HashMap<&str, usize> = series
            .iter()
            .enumerate()
            .map(|(index, id)| (id.as_str(), index))
            .collect();
        let mut records: Vec<String> = map
            .iter()
            .map(|(hash, id)| format!("{hash:016x}{:08x}", index[id.as_str()]))
            .collect();
        records.sort();
        self.occ = records.concat();
        self.series = series;
    }

    /// The cursor as stored: without its occurrence map when it would be too large.
    pub fn write(mut self) -> String {
        let text = serde_json::to_string(&self).unwrap_or_default();
        if text.len() <= MAX_CURSOR_BYTES {
            return text;
        }
        self.occ.clear();
        self.series.clear();
        serde_json::to_string(&self).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cursor() -> Cursor {
        let today = NaiveDate::from_ymd_opt(2026, 3, 1).unwrap();
        let (from, to, horizon) = windows(today);
        Cursor {
            v: 1,
            delta: "https://graph.microsoft.com/v1.0/x".into(),
            since: "2026-03-01T09:00:00Z".parse().unwrap(),
            from,
            to,
            horizon,
            occ: String::new(),
            series: Vec::new(),
        }
    }

    #[test]
    fn a_cursor_round_trips_with_its_occurrence_map_and_drops_it_when_too_large() {
        let mut cursor = cursor();
        let map: HashMap<u64, String> = [
            (occurrence_hash("o1"), "s1".to_string()),
            (occurrence_hash("o2"), "s1".to_string()),
            (occurrence_hash("o3"), "s2".to_string()),
        ]
        .into();
        cursor.set_occurrences(&map);
        let read = Cursor::read(&cursor.clone().write()).unwrap();
        assert_eq!(read.occurrences(), map);
        let huge: HashMap<u64, String> = (0..200_000)
            .map(|n| {
                (
                    occurrence_hash(&format!("occurrence-{n}")),
                    format!("series-{}", n % 5000),
                )
            })
            .collect();
        cursor.set_occurrences(&huge);
        let written = cursor.write();
        assert!(written.len() <= MAX_CURSOR_BYTES);
        assert!(Cursor::read(&written).unwrap().occurrences().is_empty());
        assert_eq!(Cursor::read("{"), None);
        assert_eq!(Cursor::read(r#"{"v":2}"#), None);
    }

    #[test]
    fn the_windows_are_fixed_until_the_delta_window_ends_within_a_year() {
        let cursor = cursor();
        let today = NaiveDate::from_ymd_opt(2026, 3, 1).unwrap();
        assert_eq!(cursor.from, NaiveDate::from_ymd_opt(2025, 12, 1).unwrap());
        assert_eq!(cursor.horizon, NaiveDate::from_ymd_opt(2031, 3, 1).unwrap());
        assert!(!cursor.due_for_rebuild(today));
        assert!(!cursor.due_for_rebuild(today + Duration::days(364)));
        assert!(cursor.due_for_rebuild(today + Duration::days(366)));
        assert_ne!(occurrence_hash("a"), occurrence_hash("b"));
        assert_eq!(occurrence_hash("a"), 0xaf63_dc4c_8601_ec8c);
    }
}
