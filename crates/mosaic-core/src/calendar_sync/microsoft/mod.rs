//! Outlook and Microsoft 365 calendars, through Microsoft Graph v1.0.
//!
//! Nothing here could be tried against Microsoft's service. What is assumed about it is data in
//! these files and listed in `docs/CALENDAR_SYNC.md` under "Outlook: what is assumed and not
//! verified".

pub mod codec;
pub mod cursor;
pub mod http;
pub mod provider;
mod write;
pub mod zones;
