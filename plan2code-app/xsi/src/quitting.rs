//! Quit, as the person answered it. The rules are in `lifecycle`; this acts on
//! them.

use std::sync::{Arc, Weak};
use std::thread;
use std::time::Duration;

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::Window;
use crate::door::{Control, ControlStatus};
use crate::lifecycle::{self, How, Quit};
use crate::scheduler::Scheduler;

/// The window's event that asks the question; `run` in it is false when no run
/// is going, only something pressed in the window.
pub const ASK_QUIT: &str = "xsi-ask-quit";
/// How long agents get to end before XSI quits anyway.
const END_LIMIT: Duration = Duration::from_secs(20);

/// Quit was pressed: at once when nothing is going, else the question in the
/// window. `show` brings the window up first.
pub fn asked(app: &AppHandle, show: impl Fn(&AppHandle)) {
    let scheduler = app.try_state::<Window>().and_then(|w| w.scheduler.clone());
    let going = scheduler.as_ref().is_some_and(|s| s.any_going());
    match lifecycle::quit(scheduler.is_some_and(|s| s.any_work())) {
        Quit::Now => app.exit(0),
        Quit::Ask => {
            show(app);
            let _ = app.emit(ASK_QUIT, json!({ "run": going }));
        }
    }
}

pub fn answered(app: &AppHandle, window: &Window, how: How) {
    let Some(scheduler) = window.scheduler.clone() else {
        if how != How::Cancel {
            app.exit(0);
        }
        return;
    };
    match how {
        How::Cancel => {}
        How::Now => quit_now(app, scheduler, Duration::ZERO),
        How::WhenDone => {
            scheduler.drain();
            quit_when_done(app, scheduler, Duration::ZERO);
        }
    }
}

/// Cut every run off, to carry on later, then quit: on a thread of its own,
/// after `first` (so an answer on its way goes out before XSI ends).
pub fn quit_now(app: &AppHandle, scheduler: Arc<Scheduler>, first: Duration) {
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(first);
        scheduler.quit_runs(END_LIMIT);
        app.exit(0);
    });
}

/// Quit once no run and nothing of the window is going (after `first` at the soonest), for a scheduler
/// that already starts no new turn. A `keep-running` before then takes the
/// door's ask back: XSI stays, unless Quit in the window is waiting too.
fn quit_when_done(app: &AppHandle, scheduler: Arc<Scheduler>, first: Duration) {
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(first);
        while scheduler.any_work() {
            if !scheduler.is_draining() {
                return;
            }
            thread::sleep(Duration::from_millis(500));
        }
        if scheduler.is_draining() {
            scheduler.settle_ended();
            app.exit(0);
        }
    });
}

/// How long a quit through the door waits, so the door's answer is out first.
const ANSWER_FIRST: Duration = Duration::from_millis(300);

/// The door's `status`, `finish-then-quit` and `quit-now`, answered from the
/// scheduler and acted on like the person's own Quit.
struct DoorControl {
    app: AppHandle,
    scheduler: Weak<Scheduler>,
}

impl Control for DoorControl {
    fn status(&self) -> ControlStatus {
        self.scheduler
            .upgrade()
            .map(|s| s.door_status())
            .unwrap_or_default()
    }

    fn finish_then_quit(&self) {
        match self.scheduler.upgrade() {
            Some(scheduler) => {
                scheduler.drain_for_door();
                quit_when_done(&self.app, scheduler, ANSWER_FIRST);
            }
            None => exit_soon(&self.app),
        }
    }

    fn quit_now(&self) {
        match self.scheduler.upgrade() {
            Some(scheduler) => quit_now(&self.app, scheduler, ANSWER_FIRST),
            None => exit_soon(&self.app),
        }
    }
    fn keep_running(&self) {
        if let Some(scheduler) = self.scheduler.upgrade() {
            scheduler.undrain();
        }
    }
}

fn exit_soon(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(ANSWER_FIRST);
        app.exit(0);
    });
}

/// Let the installer ask XSI through the door what is going, and quit it for
/// an update.
pub fn answer_door(app: &AppHandle, scheduler: &Arc<Scheduler>) {
    scheduler.shared.door.set_control(Arc::new(DoorControl {
        app: app.clone(),
        scheduler: Arc::downgrade(scheduler),
    }));
}
