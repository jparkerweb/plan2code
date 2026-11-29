//! The saved report list (`loop-reports.json`): one entry point for both the
//! Implementation Loop and the Review Loop.

use std::path::Path;

use crate::loop_report::{self, LoopReport};

/// The saved report for `spec` in `project`, when there is one.
pub fn load_reports(home: &Path, project: &Path, spec: &str) -> Option<LoopReport> {
    loop_report::load(home, project, spec)
}

/// Save `report` for `project`.
pub fn save_report(home: &Path, project: &Path, report: &LoopReport) -> Result<(), String> {
    loop_report::save(home, project, report)
}
