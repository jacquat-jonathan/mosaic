//! iCalendar items as real servers store them.

/// Joins lines with CRLF, as servers send them.
pub(super) fn crlf(text: &str) -> String {
    let mut joined = text.trim_start_matches('\n').replace('\n', "\r\n");
    if !joined.ends_with("\r\n") {
        joined.push_str("\r\n");
    }
    joined
}

/// The unfolded content lines of an item.
pub(super) fn lines(text: &str) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for physical in text.split("\r\n").filter(|line| !line.is_empty()) {
        match lines.last_mut() {
            Some(last) if physical.starts_with([' ', '\t']) => last.push_str(&physical[1..]),
            _ => lines.push(physical.to_string()),
        }
    }
    lines
}

/// The unfolded content lines of an item outside its time zone definitions.
pub(super) fn event_lines(text: &str) -> Vec<String> {
    let mut inside = false;
    lines(text)
        .into_iter()
        .filter(|line| {
            if line == "BEGIN:VTIMEZONE" {
                inside = true;
            }
            let keep = !inside;
            if line == "END:VTIMEZONE" {
                inside = false;
            }
            keep
        })
        .collect()
}

/// The values of every `name` property outside time zone definitions (parameters ignored).
pub(super) fn values(text: &str, name: &str) -> Vec<String> {
    event_lines(text)
        .into_iter()
        .filter_map(|line| {
            let (head, value) = line.split_once(':')?;
            (head.split(';').next()? == name).then(|| value.to_string())
        })
        .collect()
}

/// The item's lines as written (folds included), one entry per content line, without the lines
/// of the properties in `touched`.
pub(super) fn untouched(text: &str, touched: &[&str]) -> Vec<String> {
    let mut entries: Vec<String> = Vec::new();
    for physical in text.split("\r\n").filter(|line| !line.is_empty()) {
        match entries.last_mut() {
            Some(last) if physical.starts_with([' ', '\t']) => {
                last.push_str("\r\n");
                last.push_str(physical);
            }
            _ => entries.push(physical.to_string()),
        }
    }
    entries
        .into_iter()
        .filter(|entry| {
            let name = entry
                .split([':', ';'])
                .next()
                .unwrap_or_default()
                .to_ascii_uppercase();
            !touched.contains(&name.as_str())
        })
        .collect()
}

/// A plain event as a phone would create it.
pub(super) fn simple(uid: &str, title: &str, start: &str, end: &str) -> String {
    crlf(&format!(
        "
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Example Corp.//Phone 1.0//EN
BEGIN:VEVENT
UID:{uid}
DTSTAMP:20260101T080000Z
DTSTART:{start}
DTEND:{end}
SUMMARY:{title}
SEQUENCE:0
END:VEVENT
END:VCALENDAR"
    ))
}

/// `simple` with times on 2026-04-`day` at 10:00 UTC.
pub(super) fn on_day(uid: &str, title: &str, day: u32) -> String {
    simple(
        uid,
        title,
        &format!("202604{day:02}T100000Z"),
        &format!("202604{day:02}T110000Z"),
    )
}

/// An event made on an iPhone: a named zone with its definition, an alarm, Apple's structured
/// location (folded), and properties Mosaic knows nothing about.
pub(super) fn icloud() -> String {
    crlf(
        r#"
BEGIN:VCALENDAR
CALSCALE:GREGORIAN
PRODID:-//Apple Inc.//iOS 17.4//EN
VERSION:2.0
BEGIN:VTIMEZONE
TZID:Europe/Zurich
BEGIN:DAYLIGHT
DTSTART:19810329T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU
TZNAME:CEST
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
END:DAYLIGHT
BEGIN:STANDARD
DTSTART:19961027T030000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
TZNAME:CET
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
CREATED:20260110T081500Z
DTEND;TZID=Europe/Zurich:20260312T110000
DTSTAMP:20260110T081501Z
DTSTART;TZID=Europe/Zurich:20260312T100000
LAST-MODIFIED:20260110T081500Z
LOCATION:Bahnhofstrasse 1\, 8001 Zürich
SEQUENCE:0
SUMMARY:Dentist
UID:6F1B2C3D-AAAA-4BBB-8CCC-123456789ABC
X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-APPLE-RADIUS=70;X-TITLE="Bahnhofstr
 asse 1, 8001 Zürich":geo:47.376900,8.541700
X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC
X-APPLE-CREATOR-IDENTITY:com.apple.mobilecal
BEGIN:VALARM
ACTION:DISPLAY
DESCRIPTION:Reminder
TRIGGER:-PT30M
UID:5E7A0B11-ALARM
X-WR-ALARMUID:5E7A0B11-ALARM
X-APPLE-DEFAULT-ALARM:TRUE
END:VALARM
BEGIN:VALARM
ACTION:AUDIO
TRIGGER;VALUE=DATE-TIME:20260312T080000Z
ATTACH;VALUE=URI:Chord
UID:5E7A0B12-ALARM
END:VALARM
END:VEVENT
END:VCALENDAR"#,
    )
}

/// A meeting from Google Calendar: a video conference and attendees, organized by someone else.
pub(super) fn google() -> String {
    crlf(
        r#"
BEGIN:VCALENDAR
PRODID:-//Google Inc//Google Calendar 70.9054//EN
VERSION:2.0
CALSCALE:GREGORIAN
BEGIN:VEVENT
DTSTART:20260318T140000Z
DTEND:20260318T150000Z
DTSTAMP:20260301T101010Z
ORGANIZER;CN=Dana Example:mailto:dana@example.org
UID:0a1b2c3d4e5f6g7h8i9j@google.com
ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Dana Ex
 ample;X-NUM-GUESTS=0:mailto:dana@example.org
ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=
 TRUE;CN=user@example.test;X-NUM-GUESTS=0:mailto:user@example.test
X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij
CREATED:20260301T101000Z
DESCRIPTION:Agenda:\n- budget\n- hiring\n\nJoin: https://meet.google.com/abc
 -defg-hij
LAST-MODIFIED:20260301T101010Z
LOCATION:
SEQUENCE:2
STATUS:CONFIRMED
SUMMARY:Quarterly review
TRANSP:OPAQUE
BEGIN:VALARM
ACTION:DISPLAY
DESCRIPTION:This is an event reminder
TRIGGER:-P0DT0H10M0S
END:VALARM
END:VEVENT
END:VCALENDAR"#,
    )
}

/// An invitation sent from Outlook: Microsoft's own zone name with its definition, an HTML copy
/// of the text, and Exchange's bookkeeping.
pub(super) fn outlook() -> String {
    crlf(
        r#"
BEGIN:VCALENDAR
PRODID:Microsoft Exchange Server 2010
VERSION:2.0
METHOD:REQUEST
BEGIN:VTIMEZONE
TZID:W. Europe Standard Time
BEGIN:STANDARD
DTSTART:16010101T030000
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=10
END:STANDARD
BEGIN:DAYLIGHT
DTSTART:16010101T020000
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=3
END:DAYLIGHT
END:VTIMEZONE
BEGIN:VEVENT
ORGANIZER;CN=Morgan Example:mailto:morgan@contoso.example
ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=user@examp
 le.test:mailto:user@example.test
DESCRIPTION;LANGUAGE=en-US:Project kickoff.\n\n________________\nMicrosoft
  Teams meeting\n
UID:040000008200E00074C5B7101A82E00800000000B0C1D2E3F4A5DB01000000000000000
 0100000001234567890ABCDEF1234567890ABCDEF
SUMMARY;LANGUAGE=en-US:Project kickoff
DTSTART;TZID=W. Europe Standard Time:20260324T090000
DTEND;TZID=W. Europe Standard Time:20260324T100000
CLASS:PUBLIC
PRIORITY:5
DTSTAMP:20260302T120000Z
TRANSP:OPAQUE
STATUS:CONFIRMED
SEQUENCE:0
LOCATION;LANGUAGE=en-US:Microsoft Teams Meeting
X-MICROSOFT-CDO-APPT-SEQUENCE:0
X-MICROSOFT-CDO-OWNERAPPTID:2123456789
X-MICROSOFT-CDO-BUSYSTATUS:TENTATIVE
X-MICROSOFT-CDO-INTENDEDSTATUS:BUSY
X-MICROSOFT-CDO-ALLDAYEVENT:FALSE
X-MICROSOFT-CDO-IMPORTANCE:1
X-MICROSOFT-CDO-INSTTYPE:0
X-MICROSOFT-SKYPETEAMSMEETINGURL:https://teams.microsoft.com/l/meetup-join/
 19%3ameeting_abc%40thread.v2/0?context=%7b%22Tid%22%3a%22x%22%7d
X-MICROSOFT-DONOTFORWARDMEETING:FALSE
X-ALT-DESC;FMTTYPE=text/html:<html><body><p>Project kickoff.</p></body></ht
 ml>
BEGIN:VALARM
DESCRIPTION:REMINDER
TRIGGER;RELATED=START:-PT15M
ACTION:DISPLAY
END:VALARM
END:VEVENT
END:VCALENDAR"#,
    )
}

/// A weekly series with one skipped and one moved occurrence, in a named zone, with an alarm.
pub(super) fn series() -> String {
    crlf(
        r#"
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Example Corp.//Phone 1.0//EN
BEGIN:VEVENT
UID:series-1
DTSTAMP:20260101T080000Z
DTSTART;TZID=Europe/Zurich:20260302T090000
DTEND;TZID=Europe/Zurich:20260302T093000
RRULE:FREQ=WEEKLY;COUNT=8
EXDATE;TZID=Europe/Zurich:20260316T090000
SUMMARY:Standup
X-CUSTOM-FLAG:keep-me
BEGIN:VALARM
ACTION:DISPLAY
DESCRIPTION:Standup soon
TRIGGER:-PT5M
END:VALARM
END:VEVENT
BEGIN:VEVENT
UID:series-1
DTSTAMP:20260101T080000Z
RECURRENCE-ID;TZID=Europe/Zurich:20260309T090000
DTSTART;TZID=Europe/Zurich:20260309T140000
DTEND;TZID=Europe/Zurich:20260309T143000
SUMMARY:Standup (moved)
X-CUSTOM-FLAG:keep-me-too
END:VEVENT
END:VCALENDAR"#,
    )
}
