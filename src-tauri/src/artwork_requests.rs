//! Cancels artwork work when its last consumer goes away.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use futures_util::{future, pin_mut};
use tokio::sync::{oneshot, Semaphore};

const ACTIVE_LIMIT: usize = 4;
const REGISTERED_LIMIT: usize = ACTIVE_LIMIT * 4;
const CANCELED_LIMIT: usize = REGISTERED_LIMIT * 2;
const REQUEST_LIMIT: Duration = Duration::from_secs(12);

static REQUESTS: OnceLock<ThumbnailRequests> = OnceLock::new();
#[cfg(windows)]
static PLAYBACK_REQUESTS: OnceLock<ThumbnailRequests> = OnceLock::new();

#[derive(Default)]
struct Pending {
    active: HashMap<String, Option<oneshot::Sender<()>>>,
    canceled: VecDeque<String>,
}

pub(crate) struct ThumbnailRequests {
    pending: Mutex<Pending>,
    slots: Semaphore,
    timeout: Duration,
}

struct Registration<'a> {
    requests: &'a ThumbnailRequests,
    id: String,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.requests
            .pending
            .lock()
            .unwrap()
            .active
            .remove(&self.id);
    }
}

impl Default for ThumbnailRequests {
    fn default() -> Self {
        Self {
            pending: Mutex::default(),
            slots: Semaphore::new(ACTIVE_LIMIT),
            timeout: REQUEST_LIMIT,
        }
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 48 && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

impl ThumbnailRequests {
    pub(crate) fn cancel(&self, id: &str) {
        if !valid_id(id) {
            return;
        }
        let mut pending = self.pending.lock().unwrap();
        if let Some(active) = pending.active.get_mut(id) {
            if let Some(sender) = active.take() {
                let _ = sender.send(());
            }
        } else if !pending.canceled.iter().any(|canceled| canceled == id) {
            // IPC dispatch may deliver cancellation before registration.
            pending.canceled.push_back(id.to_owned());
            if pending.canceled.len() > CANCELED_LIMIT {
                pending.canceled.pop_front();
            }
        }
    }

    pub(crate) async fn run<T>(
        &self,
        id: String,
        work: impl Future<Output = T>,
    ) -> Result<T, &'static str> {
        if !valid_id(&id) {
            return Err("Invalid thumbnail request");
        }
        let canceled = {
            let mut pending = self.pending.lock().unwrap();
            if let Some(index) = pending.canceled.iter().position(|canceled| canceled == &id) {
                pending.canceled.remove(index);
                return Err("Thumbnail canceled");
            }
            if pending.active.len() >= REGISTERED_LIMIT || pending.active.contains_key(&id) {
                return Err("Thumbnail requests are busy");
            }
            let (sender, canceled) = oneshot::channel();
            pending.active.insert(id.clone(), Some(sender));
            canceled
        };
        let _registration = Registration { requests: self, id };
        let bounded = tokio::time::timeout(self.timeout, async {
            let _slot = self
                .slots
                .acquire()
                .await
                .expect("thumbnail semaphore stays open");
            work.await
        });
        pin_mut!(bounded);
        match future::select(canceled, bounded).await {
            future::Either::Left(_) => Err("Thumbnail canceled"),
            future::Either::Right((result, _)) => result.map_err(|_| "Thumbnail timed out"),
        }
    }
}

pub(crate) fn thumbnails() -> &'static ThumbnailRequests {
    REQUESTS.get_or_init(ThumbnailRequests::default)
}

#[cfg(windows)]
pub(crate) fn for_id(id: &str) -> &'static ThumbnailRequests {
    if id.starts_with("playback") {
        // The active station should be able to load even while the Browse
        // thumbnails fill their slots. Exact-URL recovery can try several hosts.
        return PLAYBACK_REQUESTS.get_or_init(|| ThumbnailRequests {
            pending: Mutex::default(),
            slots: Semaphore::new(1),
            timeout: Duration::from_secs(60),
        });
    }
    thumbnails()
}

#[cfg(not(windows))]
pub(crate) fn for_id(_: &str) -> &'static ThumbnailRequests {
    thumbnails()
}
