//! Writing to Outlook: create, update and delete, each sent whole or not at all.
//!
//! Every write is calendar-scoped and conditional (`If-Match` with the `@odata.etag`). Before an
//! update or a delete, the item is located in its calendar and its version recomputed with the
//! stored version's own horizon: an item gone from the calendar is `NotFound` (nothing is written
//! into Deleted Items or another calendar), an item that changed is a `Conflict`, and an
//! inconclusive answer fails the calendar's queued writes for the pass without concluding
//! anything. Everything that can't be sent at all was refused by the codec before this, so
//! nothing here returns `Unsendable`.

use super::codec::{self, Envelope, OccurrenceOp};
use super::http::{self, Place, Request};
use super::provider::{GraphProvider, Kind, Located, Placed, segment};
use crate::calendar_sync::oauth::Authorizer;
use crate::calendar_sync::provider::ProviderError;
use serde_json::Value;

fn envelope(payload: &str) -> Result<Envelope, ProviderError> {
    serde_json::from_str(payload)
        .map_err(|_| ProviderError::Incomplete("the change to send can't be read".into()))
}

fn inconclusive() -> ProviderError {
    ProviderError::Incomplete(super::provider::INCONCLUSIVE.into())
}

/// Looks the event up by its `MosaicUid` in the calendar. `None` only from a complete, parsed
/// answer with every page followed.
async fn by_uid<A: Authorizer>(
    provider: &GraphProvider<A>,
    calendar: &str,
    uid: &str,
) -> Result<Option<String>, ProviderError> {
    let filter = format!(
        "singleValueExtendedProperties/Any(ep: ep/id eq '{}' and ep/value eq '{}')",
        codec::property_id(codec::UID_PROPERTY),
        uid.replace('\'', "''")
    );
    let mut url = provider.transport().url(&format!(
        "{}/events?$filter={}&$select=id",
        GraphProvider::<A>::calendar_path(calendar),
        segment(&filter)
    ))?;
    loop {
        let answer = provider.send(Request::get(&url)).await?;
        if !answer.ok() {
            return Err(match http::failure(Place::CalendarRead, &answer) {
                ProviderError::Unavailable(_) => ProviderError::Incomplete(
                    "Outlook couldn't say whether the event is there already".into(),
                ),
                other => other,
            });
        }
        let page = answer.json()?;
        let values = page
            .get("value")
            .and_then(Value::as_array)
            .ok_or_else(|| ProviderError::Incomplete("Outlook's answer can't be read".into()))?;
        if let Some(found) = values.iter().find_map(|value| value.get("id")?.as_str()) {
            return Ok(Some(found.to_string()));
        }
        match page.get("@odata.nextLink") {
            None => return Ok(None),
            Some(Value::String(link)) => url = provider.transport().link(link)?,
            Some(_) => {
                return Err(ProviderError::Incomplete(
                    "Outlook's answer can't be read".into(),
                ));
            }
        }
    }
}

pub(super) async fn create<A: Authorizer>(
    provider: &GraphProvider<A>,
    calendar: &str,
    uid: &str,
    payload: &str,
) -> Result<String, ProviderError> {
    let envelope = envelope(payload)?;
    let Some(body) = envelope.create else {
        return Err(ProviderError::Incomplete(
            "the change to send can't be read".into(),
        ));
    };
    // An earlier create whose answer was lost, or the same event from elsewhere.
    if let Some(found) = by_uid(provider, calendar, uid).await? {
        return Err(ProviderError::Conflict {
            remote_id: Some(found),
        });
    }
    let url = provider.transport().url(&format!(
        "{}/events",
        GraphProvider::<A>::calendar_path(calendar)
    ))?;
    let body = body.to_string();
    let answer = provider
        .send(Request {
            method: "POST",
            body: Some(&body),
            ..Request::get(&url)
        })
        .await;
    provider.wrote(calendar);
    let answer = answer?;
    if !answer.ok() {
        return Err(http::failure(Place::Write, &answer));
    }
    let created = answer.json()?;
    let id = created
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| ProviderError::Incomplete("Outlook's answer can't be read".into()))?;
    let intended = &envelope.intended;
    if !intended.cancelled.is_empty() || !intended.overrides.is_empty() {
        // A series created again from what Mosaic last read: its skipped and edited occurrences
        // follow at once, named by the ids Outlook gives them now. If this stops half way, the
        // next pass finds the series by its uid and sends the rest as a change.
        let horizon = envelope
            .horizon
            .as_deref()
            .and_then(|text| chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d").ok())
            .unwrap_or_else(|| provider.horizon(calendar));
        let Some((_, fresh)) = provider
            // Made in this calendar a moment ago.
            .fetch_item_at(calendar, &id, Some(Kind::Series), horizon, Placed::Seen)
            .await?
        else {
            return Err(ProviderError::Incomplete(
                "the event left the calendar while it was being created".into(),
            ));
        };
        for operation in codec::operations_after_create(intended, &fresh)? {
            let (method, id, etag, body) = match &operation {
                OccurrenceOp::Delete { id, etag, .. } => ("DELETE", id, etag, None),
                OccurrenceOp::Patch { id, etag, body, .. } => {
                    ("PATCH", id, etag, Some(body.to_string()))
                }
            };
            let etag = etag.as_deref().ok_or_else(|| {
                ProviderError::Incomplete("Outlook's answer can't be read".into())
            })?;
            send_one(provider, method, calendar, id, etag, body.as_deref()).await?;
        }
    }
    Ok(id)
}

/// The check before writing: the item is in the calendar and still has `version`. Returns its
/// payload as read now.
async fn checked<A: Authorizer>(
    provider: &GraphProvider<A>,
    calendar: &str,
    remote_id: &str,
    version: &str,
) -> Result<codec::Payload, ProviderError> {
    let parts = codec::version_parts(version);
    let kind = parts.map(|(_, single, _)| if single { Kind::Single } else { Kind::Series });
    match provider.located(calendar, remote_id, kind).await? {
        Located::Present => {}
        Located::Removed => return Err(ProviderError::NotFound),
        Located::Inconclusive => return Err(inconclusive()),
    }
    let horizon = parts
        .map(|(_, _, horizon)| horizon)
        .unwrap_or_else(|| provider.horizon(calendar));
    let Some((item, payload)) = provider
        .fetch_item_at(calendar, remote_id, kind, horizon, Placed::Seen)
        .await?
    else {
        return Err(ProviderError::NotFound);
    };
    if item.version != version {
        return Err(ProviderError::Conflict { remote_id: None });
    }
    Ok(payload)
}

async fn send_one<A: Authorizer>(
    provider: &GraphProvider<A>,
    method: &str,
    calendar: &str,
    id: &str,
    etag: &str,
    body: Option<&str>,
) -> Result<(), ProviderError> {
    let url = provider.transport().url(&format!(
        "{}/events/{}",
        GraphProvider::<A>::calendar_path(calendar),
        segment(id)
    ))?;
    let answer = provider
        .send(Request {
            method,
            if_match: Some(etag),
            body,
            ..Request::get(&url)
        })
        .await;
    provider.wrote(calendar);
    let answer = answer?;
    if answer.ok() {
        Ok(())
    } else {
        Err(http::failure(Place::Write, &answer))
    }
}

pub(super) async fn update<A: Authorizer>(
    provider: &GraphProvider<A>,
    calendar: &str,
    remote_id: &str,
    version: &str,
    payload: &str,
) -> Result<(), ProviderError> {
    let envelope = envelope(payload)?;
    let now = checked(provider, calendar, remote_id, version).await?;
    let etag = now
        .master
        .get("@odata.etag")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| ProviderError::Incomplete("Outlook's answer can't be read".into()))?;
    // Each occurrence operation names an occurrence Outlook lists now, with its etag of now.
    let mut operations = Vec::new();
    for operation in &envelope.occurrences {
        let id = match operation {
            OccurrenceOp::Delete { id, .. } | OccurrenceOp::Patch { id, .. } => id,
        };
        let Some(listed) = now.occurrences.iter().find(|listed| &listed.id == id) else {
            return Err(ProviderError::Incomplete(
                "an occurrence to change is not among those Outlook lists now".into(),
            ));
        };
        let Some(etag) = listed.etag.clone() else {
            return Err(ProviderError::Incomplete(
                "Outlook's answer can't be read".into(),
            ));
        };
        operations.push((operation, etag));
    }
    if let Some(patch) = &envelope.master_patch {
        let body = patch.to_string();
        send_one(provider, "PATCH", calendar, remote_id, &etag, Some(&body)).await?;
        if !operations.is_empty() {
            // The master's change may have given its occurrences new etags (not their ids:
            // the codec sends no occurrence operation with a change of times).
            let horizon = codec::version_parts(version)
                .map(|(_, _, horizon)| horizon)
                .unwrap_or_else(|| provider.horizon(calendar));
            let Some((_, fresh)) = provider
                .fetch_item_at(
                    calendar,
                    remote_id,
                    Some(Kind::Series),
                    horizon,
                    Placed::Seen,
                )
                .await?
            else {
                return Err(ProviderError::Incomplete(
                    "the event left the calendar while it was being changed".into(),
                ));
            };
            for (operation, etag) in &mut operations {
                let id = match operation {
                    OccurrenceOp::Delete { id, .. } | OccurrenceOp::Patch { id, .. } => id,
                };
                match fresh.occurrences.iter().find(|listed| &listed.id == id) {
                    Some(listed) => *etag = listed.etag.clone().unwrap_or_default(),
                    None => {
                        return Err(ProviderError::Incomplete(
                            "an occurrence to change is not among those Outlook lists now".into(),
                        ));
                    }
                }
            }
        }
    }
    for (operation, etag) in operations {
        match operation {
            OccurrenceOp::Delete { id, .. } => {
                send_one(provider, "DELETE", calendar, id, &etag, None).await?;
            }
            OccurrenceOp::Patch { id, body, .. } => {
                let body = body.to_string();
                send_one(provider, "PATCH", calendar, id, &etag, Some(&body)).await?;
            }
        }
    }
    Ok(())
}

pub(super) async fn delete<A: Authorizer>(
    provider: &GraphProvider<A>,
    calendar: &str,
    remote_id: &str,
    version: &str,
) -> Result<(), ProviderError> {
    let now = checked(provider, calendar, remote_id, version).await?;
    let etag = now
        .master
        .get("@odata.etag")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| ProviderError::Incomplete("Outlook's answer can't be read".into()))?;
    send_one(provider, "DELETE", calendar, remote_id, &etag, None).await
}
