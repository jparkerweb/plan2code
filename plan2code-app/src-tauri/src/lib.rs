//! The parts of the app that tests reach directly.

pub mod agent_manager;
pub mod agents;
pub mod announce;
pub mod attention;
pub mod board_files;
pub mod brief;
pub mod console_supervisor;
pub mod handoff;
pub mod hosts;
pub mod log;
pub mod loop_checks;
pub mod loop_commit;
pub mod loop_driver;
pub mod loop_line;
pub mod loop_mark;
pub mod loop_notify;
pub mod loop_report;
pub mod loop_shared;
pub mod loop_tools;
pub mod models;
pub mod node_check;
pub mod phase_rounds;
pub mod project;
pub mod pty_host;
pub mod quit_prompt;
pub mod restart_brief;
pub mod review_loop;
pub mod review_report;
pub mod round_boundary;
pub mod round_logic;
pub mod session_reader;
pub mod settings;
#[cfg(windows)]
pub mod task_dialog;
#[cfg(unix)]
pub mod term_signal;
pub mod ui_confirm;
pub mod versions;
pub mod xsi_busy;
