//! Coordinate a native close request with pending settings in the webview.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Close,
    Quit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Request {
    pub id: u64,
    pub action: Action,
    acknowledged: bool,
    page_lost: bool,
}

#[derive(Default)]
pub struct Requests {
    sequence: u64,
    pending: Option<Request>,
}

impl Requests {
    pub fn begin(&mut self, action: Action) -> Option<Request> {
        if let Some(pending) = self.pending {
            // Repeated clicks must not extend the fallback deadline. An
            // explicit Quit can still replace an ordinary close-to-tray.
            if pending.action == Action::Quit || pending.action == action {
                return None;
            }
        }
        self.sequence = self.sequence.checked_add(1)?;
        let request = Request {
            id: self.sequence,
            action,
            acknowledged: false,
            page_lost: false,
        };
        self.pending = Some(request);
        Some(request)
    }

    pub fn acknowledge(&mut self, id: u64) -> bool {
        match self.pending.as_mut() {
            Some(request) if request.id == id && !request.page_lost => {
                request.acknowledged = true;
                true
            }
            _ => false,
        }
    }

    pub fn complete(&mut self, id: u64, saved: bool) -> Option<Action> {
        let request = self.pending?;
        if request.id != id || !request.acknowledged {
            return None;
        }
        self.pending = None;
        saved.then_some(request.action)
    }

    pub fn fallback(&mut self, id: u64) -> Option<Action> {
        let request = self.pending?;
        if request.id != id || request.acknowledged {
            return None;
        }
        self.pending = None;
        Some(request.action)
    }

    /// The page that could answer the pending request is gone. Call this only
    /// for a new document or a dead page process, never for a slow page.
    pub fn page_lost(&mut self) {
        let Some(request) = self.pending.as_mut() else {
            return;
        };
        if request.acknowledged {
            // No completion can follow. Leave the app open, since the save's
            // result is unknown, and let the next Close or Quit start afresh.
            self.pending = None;
        } else {
            // No page is left to answer this request, so its fallback still
            // applies. A late reply from the old page must not cancel it.
            request.page_lost = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_live_page_must_finish_saving_before_closing() {
        let mut requests = Requests::default();
        let close = requests.begin(Action::Close).unwrap();
        assert_eq!(requests.complete(close.id, true), None);
        assert!(requests.acknowledge(close.id));
        assert_eq!(requests.fallback(close.id), None);
        assert_eq!(requests.complete(close.id, true), Some(Action::Close));
        assert_eq!(requests.complete(close.id, true), None);
    }

    #[test]
    fn save_failure_cancels_close_and_allows_retry() {
        let mut requests = Requests::default();
        let quit = requests.begin(Action::Quit).unwrap();
        requests.acknowledge(quit.id);
        assert_eq!(requests.complete(quit.id, false), None);
        assert_eq!(requests.fallback(quit.id), None);
        let retry = requests.begin(Action::Quit).unwrap();
        assert_ne!(quit.id, retry.id);
        assert_eq!(requests.fallback(quit.id), None);
        assert_eq!(requests.fallback(retry.id), Some(Action::Quit));
    }

    #[test]
    fn an_unresponsive_page_does_not_trap_the_app() {
        let mut requests = Requests::default();
        let quit = requests.begin(Action::Quit).unwrap();
        assert!(requests.begin(Action::Quit).is_none());
        assert!(requests.begin(Action::Close).is_none());
        assert_eq!(requests.fallback(quit.id), Some(Action::Quit));
        assert!(!requests.acknowledge(quit.id));
    }

    #[test]
    fn quit_supersedes_close_and_ignores_old_replies() {
        let mut requests = Requests::default();
        let close = requests.begin(Action::Close).unwrap();
        requests.acknowledge(close.id);
        let quit = requests.begin(Action::Quit).unwrap();
        assert_ne!(close.id, quit.id);
        assert!(!requests.acknowledge(close.id));
        assert_eq!(requests.complete(close.id, true), None);
        assert_eq!(requests.fallback(close.id), None);
        requests.acknowledge(quit.id);
        assert_eq!(requests.complete(quit.id, true), Some(Action::Quit));
    }

    #[test]
    fn losing_a_page_that_acknowledged_quit_allows_a_fresh_request() {
        for action in [Action::Quit, Action::Close] {
            let mut requests = Requests::default();
            let lost = requests.begin(Action::Quit).unwrap();
            assert!(requests.acknowledge(lost.id));
            requests.page_lost();
            // The interrupted save must not turn into a quit by itself.
            assert_eq!(requests.fallback(lost.id), None);

            let retry = requests
                .begin(action)
                .expect("a lost page blocked the retry");
            assert_ne!(lost.id, retry.id);
            assert!(!requests.acknowledge(lost.id));
            assert_eq!(requests.complete(lost.id, true), None);
            assert!(requests.acknowledge(retry.id));
            assert_eq!(requests.complete(lost.id, true), None);
            assert_eq!(requests.fallback(lost.id), None);
            assert_eq!(requests.complete(retry.id, true), Some(action));
        }
    }

    #[test]
    fn a_slow_live_page_keeps_the_quit_it_acknowledged() {
        let mut requests = Requests::default();
        // The first document load has no request to release.
        requests.page_lost();
        let quit = requests.begin(Action::Quit).unwrap();
        assert!(requests.acknowledge(quit.id));
        assert_eq!(requests.fallback(quit.id), None);
        assert!(requests.begin(Action::Quit).is_none());
        assert!(requests.begin(Action::Close).is_none());
        assert_eq!(requests.complete(quit.id, true), Some(Action::Quit));
    }

    #[test]
    fn a_crashed_page_cannot_block_the_next_quit() {
        for action in [Action::Quit, Action::Close] {
            let mut requests = Requests::default();
            let lost = requests.begin(action).unwrap();
            assert!(requests.acknowledge(lost.id));
            // The process dies, then WebView2 may also load an error page.
            requests.page_lost();
            requests.page_lost();

            // No page answers the retry, so its fallback acts exactly once.
            let retry = requests
                .begin(Action::Quit)
                .expect("a dead page blocked Quit");
            requests.page_lost();
            assert_eq!(requests.fallback(lost.id), None);
            assert_eq!(requests.fallback(retry.id), Some(Action::Quit));
            assert_eq!(requests.fallback(retry.id), None);
            assert_eq!(requests.complete(retry.id, true), None);
        }
    }

    #[test]
    fn a_late_reply_from_a_lost_page_does_not_cancel_the_fallback() {
        let mut requests = Requests::default();
        let quit = requests.begin(Action::Quit).unwrap();
        requests.page_lost();
        assert!(!requests.acknowledge(quit.id));
        assert_eq!(requests.complete(quit.id, true), None);
        assert_eq!(requests.fallback(quit.id), Some(Action::Quit));
    }
}
