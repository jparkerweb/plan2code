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
    fn quit_in_the_menu_exits() {
        assert_eq!(answer(Ask::Quit), Answer::Exit);
    }
}
