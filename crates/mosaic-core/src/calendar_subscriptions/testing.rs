//! Test doubles for [`CalendarSubscriptions`](super::CalendarSubscriptions): an in-memory
//! [`SecretStore`] and a [`FeedFetcher`] that answers from a script. Only in test builds and with
//! the `test-support` feature, so other crates (`mosaic-cli`) can test their wrappers without the
//! Keychain or the network.

use super::{DownloadedFeed, FeedFetcher, SecretStore, Url, Validators};
use crate::{Error, Result};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

/// Secrets kept in memory, by id. Reads can be made to fail with the secrets still there, as
/// a locked Keychain's do ([`MemorySecrets::fail_reads`]).
#[derive(Debug, Default)]
pub struct MemorySecrets(pub Mutex<HashMap<String, String>>, AtomicBool);

impl MemorySecrets {
    /// Every stored secret, by id.
    pub fn all(&self) -> HashMap<String, String> {
        self.0.lock().unwrap().clone()
    }

    /// From now on (`true`) every read fails without saying whether the secret is there, as a
    /// locked Keychain's does; what is stored stays.
    pub fn fail_reads(&self, fail: bool) {
        self.1.store(fail, Ordering::SeqCst);
    }
}

impl SecretStore for MemorySecrets {
    fn set(&self, id: &str, value: &str) -> Result<()> {
        self.0.lock().unwrap().insert(id.into(), value.into());
        Ok(())
    }
    fn find(&self, id: &str) -> Result<Option<String>> {
        if self.1.load(Ordering::SeqCst) {
            return Err(Error::Invalid("the Keychain is locked".into()));
        }
        Ok(self.0.lock().unwrap().get(id).cloned())
    }
    fn delete(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }
}

/// Answers each download with the next scripted response and records what was asked for. A
/// download with nothing scripted panics.
#[derive(Debug, Default)]
pub struct ScriptedFetcher {
    pub responses: Mutex<VecDeque<Result<Option<DownloadedFeed>>>>,
    pub calls: Mutex<Vec<(String, Validators)>>,
}

impl ScriptedFetcher {
    /// Queues the answer to the next download.
    pub fn respond(&self, response: Result<Option<DownloadedFeed>>) {
        self.responses.lock().unwrap().push_back(response);
    }

    /// The downloads asked for since the last call: each URL and its validators.
    pub fn take_calls(&self) -> Vec<(String, Validators)> {
        std::mem::take(&mut self.calls.lock().unwrap())
    }
}

impl FeedFetcher for ScriptedFetcher {
    async fn fetch(&self, url: Url, validators: &Validators) -> Result<Option<DownloadedFeed>> {
        self.calls
            .lock()
            .unwrap()
            .push((url.to_string(), validators.clone()));
        self.responses
            .lock()
            .unwrap()
            .pop_front()
            .expect("no download was expected")
    }
}
