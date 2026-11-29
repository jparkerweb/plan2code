//! Loop machinery both the Implementation Loop (`loop_driver`) and the Review
//! Loop call: starting an agent session, the watcher, the retry rule, the
//! saved report list and the notification.

pub mod report_list;
pub mod retry;
pub mod rounds;
pub mod session;
pub mod watch;

use crate::loop_notify::{self, NotifyKind};

/// Send a notification of `kind` to `url`; the reason it failed, if it did.
pub fn notify(kind: NotifyKind, url: &str, param: &str, message: &str) -> Result<(), String> {
    loop_notify::send(kind, url, param, message)
}
