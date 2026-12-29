//! What XSI does when its window or the whole program is asked to end. It runs
//! on schedules, so closing the window must not stop it: only Quit does.

/// Something that asks XSI to end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ask {
    /// The window's close button.
    CloseWindow,
    /// The runtime wants to exit. `code` is `None` when it decided that itself
    /// (its last window went away) and `Some` when the program asked.
    Exit { code: Option<i32> },
    /// Quit in the tray menu.
    Quit,
}

/// What XSI does about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    /// Hide the window and keep it for next time.
    HideWindow,
    /// Refuse to exit.
    StayRunning,
    /// End the program.
    Exit,
}

/// What Quit does while a run may be going.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quit {
    /// Nothing is going: quit at once.
    Now,
    /// A run, or something pressed in the window, is going: ask the person
    /// first.
    Ask,
}

/// The person's answer to that question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum How {
    /// When the run is done; no new turns start.
    WhenDone,
    /// Now, and carry on later from the last finished step.
    Now,
    Cancel,
}

pub fn quit(at_work: bool) -> Quit {
    if at_work {
        Quit::Ask
    } else {
        Quit::Now
    }
}

impl How {
    pub fn of(word: &str) -> Option<How> {
        match word {
            "when-done" => Some(How::WhenDone),
            "now" => Some(How::Now),
            "cancel" => Some(How::Cancel),
            _ => None,
        }
    }
}

pub fn answer(ask: Ask) -> Answer {
    match ask {
        Ask::CloseWindow => Answer::HideWindow,
        Ask::Exit { code: None } => Answer::StayRunning,
        Ask::Exit { code: Some(_) } | Ask::Quit => Answer::Exit,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_the_window_hides_it() {
        assert_eq!(answer(Ask::CloseWindow), Answer::HideWindow);
    }

    #[test]
    fn an_exit_nobody_asked_for_is_refused() {
        assert_eq!(answer(Ask::Exit { code: None }), Answer::StayRunning);
    }

    #[test]
    fn an_exit_with_a_code_goes_through() {
        assert_eq!(answer(Ask::Exit { code: Some(0) }), Answer::Exit);
        assert_eq!(answer(Ask::Exit { code: Some(1) }), Answer::Exit);
    }

    #[test]
    fn quit_asks_only_while_a_run_is_going() {
        assert_eq!(quit(false), Quit::Now);
        assert_eq!(quit(true), Quit::Ask);
        assert_eq!(How::of("when-done"), Some(How::WhenDone));
        assert_eq!(How::of("now"), Some(How::Now));
        assert_eq!(How::of("cancel"), Some(How::Cancel));
        assert_eq!(How::of("later"), None);
    }

    #[test]
    fn quit_in_the_menu_exits() {
        assert_eq!(answer(Ask::Quit), Answer::Exit);
    }
}
