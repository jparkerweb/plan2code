//! What a Restart can leave for the dashboard: the restart brief, written as a
//! pick-up handoff, so the fresh agent (which starts on the plain `/plan2code`
//! prompt and lands on the dashboard) finds the chip waiting. It is written
//! only when the person says so: New Session's confirm asks first, from
//! `brief_offer`. Nothing new is stored anywhere: the brief is built from the
//! session's files each time.

use std::path::Path;
use std::sync::Mutex;

use chrono::{DateTime, Local};
use serde::Serialize;
use serde_json::Value;

use crate::brief;
use crate::handoff;
use crate::session_reader;

pub const READY_NOTE: &str = "Brief ready on the dashboard";

/// The handoff the last Restart wrote. The next Restart retires it if the person
/// has not picked it up, so unused briefs do not pile up as chips.
static LAST_BRIEF: Mutex<Option<String>> = Mutex::new(None);

/// What New Session's confirm names when it asks whether to leave a handoff:
/// the skill the session was running, its name as the dashboard shows it
/// ("Git", "Quick task"), and its spec.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BriefOffer {
    pub skill: String,
    pub label: String,
    pub spec: Option<String>,
    /// The step that finished, by its label, when `skill` is the one after it.
    /// `None` while `skill` itself is part way through.
    pub finished: Option<String>,
}

/// The handoff a New Session on session `sid` could leave, without writing
/// it. A finished session offers the step its finished screen names next, so
/// the handoff starts that step and not the one just done. `None` when there is
/// nothing worth picking up: a workflow with no mapped skill (the dashboard, or
/// one not yet known), a finished session whose next command starts no
/// Plan2Code skill, and one that has posted nothing yet (no spec, progress,
/// activity or questions), whose brief would only repeat the skill's name.
pub fn brief_offer(console_home: &Path, sid: &str) -> Result<Option<BriefOffer>, String> {
    let session = session_reader::load(console_home, sid).map_err(|e| e.to_string())?;
    Ok(offer_in(&session.state))
}

fn offer_in(state: &Value) -> Option<BriefOffer> {
    let current = text(state, "workflow").unwrap_or("");
    let finished = brief::finish_of(state).is_some();
    let workflow = offered_workflow(state)?;
    let skill = brief::skill_for_workflow(workflow)?;
    if !finished && empty(state) {
        return None;
    }
    Some(BriefOffer {
        skill: skill.to_string(),
        label: workflow_label(workflow).to_string(),
        spec: brief::spec_of(state).filter(|s| valid_spec(s)),
        // Empty for a step with no label of its own (Test, Themes).
        finished: finished.then(|| match brief::skill_for_workflow(current) {
            Some(_) => workflow_label(current).to_string(),
            None => String::new(),
        }),
    })
}

/// The workflow a handoff would start: the next step of a finished session,
/// else the session's own.
fn offered_workflow(state: &Value) -> Option<&str> {
    if brief::finish_of(state).is_some() {
        return brief::next_workflow(state);
    }
    text(state, "workflow")
}

/// A workflow's name as the dashboard shows it: its card's `title` in
/// `src/web-console/public/skills.js`, or the skill's `name` for one with no
/// card (Implement + Review). `scripts/test-app-meter.mjs` holds this table to
/// that file. Every workflow `brief::skill_for_workflow` maps has one; anything
/// else keeps its own word.
fn workflow_label(workflow: &str) -> &str {
    match workflow {
        "init" => "Set up this project",
        "init-update" => "Refresh AGENTS.md",
        "pathfinder" => "Pathfinder",
        "plan" => "Plan",
        "revise-plan" => "Revise the plan",
        "quick-task" => "Quick task",
        "document" => "Document",
        "implement" => "Implement",
        "implement-review" => "Implement + Review",
        "review" => "Review",
        "finalize" => "Finalize",
        "handoff" => "Handoff",
        "git" => "Git",
        "changelog" => "Changelog",
        "xray" => "Codebase X-ray",
        "diagnose" => "Diagnose a bug",
        other => other,
    }
}

/// Write the brief for session `sid` as a handoff. Returns the handoff's id,
/// or `None` when `brief_offer` has nothing to offer. A session that names no
/// worktree is an error, not a `None`, since that is a broken session rather
/// than an empty one.
pub fn leave_brief(
    console_home: &Path,
    handoffs: &Path,
    sid: &str,
    when: DateTime<Local>,
) -> Result<Option<String>, String> {
    let session = session_reader::load(console_home, sid).map_err(|e| e.to_string())?;
    let state = &session.state;
    let (Some(offer), Some(workflow)) = (offer_in(state), offered_workflow(state)) else {
        return Ok(None);
    };
    let skill = offer.skill.as_str();
    let worktree = text(state, "worktree").ok_or("the session names no worktree")?;
    let project = text(state, "project").unwrap_or(worktree);
    let spec = offer.spec.as_deref();
    let spec_dir = spec.map(|s| Path::new(worktree).join(s));
    let git = brief::git_summary(Path::new(worktree));
    let events = session_reader::read_ndjson(&session.dir.join("events.ndjson"));
    let body = brief::build_brief(state, spec_dir.as_deref(), git.as_ref(), &events);
    let what = match &offer.finished {
        Some(_) => format!("Next: {}", offer.label),
        None => format!("Restart of {skill}"),
    };
    let title = match spec {
        Some(spec) => format!("{what} on {spec}"),
        None => what,
    };
    let record = handoff::Record {
        title: &title,
        worktree,
        project,
        spec,
        workflow,
        skill,
    };
    handoff::write(handoffs, when, &record, &body).map(Some)
}

/// The spec session `sid` was on, if the fresh dashboard's picker can offer
/// it: the one a skill's handoff would name (`brief::spec_of`), or, from the dashboard itself, the spec its picker
/// had selected (the page's draft keeps it as `specSel`).
pub fn spec_in(console_home: &Path, sid: &str) -> Option<String> {
    let session = session_reader::load(console_home, sid).ok()?;
    let spec = if text(&session.state, "workflow") == Some("dashboard") {
        let draft = std::fs::read_to_string(session.dir.join("draft.json")).ok()?;
        let draft: Value = serde_json::from_str(&draft).ok()?;
        text(&draft, "specSel")?.to_string()
    } else {
        brief::spec_of(&session.state)?
    };
    valid_spec(&spec).then_some(spec)
}

/// Leave the spec session `sid` was on for the next dashboard in the same
/// folder (the web console's `spec-carry.mjs` reads and removes it). A hint
/// only: nothing here fails a Restart, a failed write loses the preselection.
pub fn leave_spec(console_home: &Path, sid: &str, now_ms: i64) {
    let Some(spec) = spec_in(console_home, sid) else {
        return;
    };
    let Ok(session) = session_reader::load(console_home, sid) else {
        return;
    };
    let Some(worktree) = text(&session.state, "worktree") else {
        return;
    };
    let entry = serde_json::json!({ "project": worktree, "spec": spec, "at": now_ms });
    let _ = std::fs::create_dir_all(console_home);
    let _ = std::fs::write(console_home.join("spec-carry.json"), entry.to_string());
}

/// What New Session's confirm can offer for session `sid`, read from the real
/// console folder. `None` when there is nothing to offer or it cannot be read.
pub fn offer_for_restart(sid: &str) -> Option<BriefOffer> {
    let console_home = session_reader::console_home()?;
    brief_offer(&console_home, sid).ok().flatten()
}

/// The bar's line for a Restart on session `sid`, written to the real console
/// and handoff folders. `leave` is the person's answer to New Session's
/// confirm: without a yes nothing is written. `None` when nothing was left.
pub fn note_for_restart(sid: &str, leave: bool) -> Option<String> {
    let console_home = session_reader::console_home()?;
    let handoffs = handoff::handoffs_dir()?;
    note_with(&console_home, &handoffs, sid, handoff::now(), leave)
}

fn note_with(
    console_home: &Path,
    handoffs: &Path,
    sid: &str,
    when: DateTime<Local>,
    leave: bool,
) -> Option<String> {
    if !leave {
        return None;
    }
    match leave_brief(console_home, handoffs, sid, when) {
        Ok(Some(id)) => {
            let previous = LAST_BRIEF
                .lock()
                .ok()
                .and_then(|mut last| last.replace(id.clone()));
            if let Some(previous) = previous.filter(|p| *p != id) {
                let _ = handoff::retire_if_unused(handoffs, &previous);
            }
            Some(READY_NOTE.to_string())
        }
        Ok(None) => None,
        Err(why) => Some(format!("The brief could not be written: {why}")),
    }
}

fn text<'a>(state: &'a Value, key: &str) -> Option<&'a str> {
    state
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// Nothing a fresh agent could pick up beyond the skill's name.
fn empty(state: &Value) -> bool {
    let stage = state.get("headline").and_then(|h| text(h, "stage"));
    let activity = state
        .get("agent")
        .and_then(|a| text(a, "activity"))
        .filter(|a| !a.trim().is_empty());
    let items = state
        .get("items")
        .and_then(Value::as_array)
        .is_some_and(|items| !items.is_empty());
    text(state, "specDir").is_none() && stage.is_none() && activity.is_none() && !items
}

fn valid_spec(spec: &str) -> bool {
    spec.strip_prefix("specs/").is_some_and(|name| {
        !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\'])
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use std::fs;
    use std::path::PathBuf;

    fn fixture(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("plan2code-restart-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A console home with one session on `workflow`, and a project with a spec.
    fn session(name: &str, workflow: &str, spec: Option<&str>) -> (PathBuf, PathBuf, PathBuf) {
        let root = fixture(name);
        let home = root.join("console");
        let project = root.join("project");
        let dir = home.join("sessions").join("s1");
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&project).unwrap();
        let state = serde_json::json!({
            "schema": 1,
            "workflow": workflow,
            "specDir": spec,
            "worktree": project.to_string_lossy(),
            "project": project.to_string_lossy(),
            "headline": { "stage": "Phase 5: Restart brief", "cleared": 4, "total": 11 },
            "items": [],
        });
        fs::write(dir.join("state.json"), state.to_string()).unwrap();
        (home, project, root.join("handoffs"))
    }

    fn when() -> DateTime<Local> {
        Local.with_ymd_and_hms(2026, 10, 21, 14, 5, 0).unwrap()
    }

    #[test]
    fn a_mid_implement_session_leaves_a_pick_up_the_dashboard_lists() {
        let (home, project, handoffs) = session("pickup", "implement", Some("specs/feature"));
        let spec = project.join("specs").join("feature");
        fs::create_dir_all(&spec).unwrap();
        fs::write(
            spec.join("overview.md"),
            "- [/] [Phase 5: Restart](./phase-5.md)\n",
        )
        .unwrap();
        fs::write(
            spec.join("phase-5.md"),
            "- [ ] **Task 5.1:** Create the reader\n",
        )
        .unwrap();

        let id = leave_brief(&home, &handoffs, "s1", when())
            .unwrap()
            .expect("a handoff");
        assert_eq!(id, "2026-10-21-1405-handoff");
        let record: Value =
            serde_json::from_str(&fs::read_to_string(handoffs.join(format!("{id}.json"))).unwrap())
                .unwrap();
        assert_eq!(record["workflow"], "implement");
        assert_eq!(record["spec"], "specs/feature");
        let doc = fs::read_to_string(handoffs.join(format!("{id}.md"))).unwrap();
        assert!(doc.contains("## Next task\n\nTask 5.1: Create the reader"));
        assert!(doc.contains("Phase 5: Restart brief: 4 of 11 done."));
    }

    fn carried(home: &Path) -> Option<Value> {
        let text = fs::read_to_string(home.join("spec-carry.json")).ok()?;
        serde_json::from_str(&text).ok()
    }

    #[test]
    fn a_skill_session_carries_its_spec_to_the_next_dashboard() {
        let (home, project, _) = session("carry-skill", "implement", Some("specs/feature"));
        leave_spec(&home, "s1", 1234);
        let entry = carried(&home).expect("a carry file");
        assert_eq!(entry["spec"], "specs/feature");
        assert_eq!(entry["project"], project.to_string_lossy().as_ref());
        assert_eq!(entry["at"], 1234);
    }

    #[test]
    fn a_dashboard_session_carries_the_spec_its_picker_had() {
        let (home, _, _) = session("carry-dash", "dashboard", None);
        let draft = home.join("sessions").join("s1").join("draft.json");
        fs::write(&draft, r#"{"specSel":"specs/other"}"#).unwrap();
        leave_spec(&home, "s1", 1);
        assert_eq!(carried(&home).unwrap()["spec"], "specs/other");
        // Start from scratch, a handoff pick and an untouched picker carry nothing.
        for body in [r#"{"specSel":null}"#, r#"{"specSel":"handoff:x"}"#, "{}"] {
            let _ = fs::remove_file(home.join("spec-carry.json"));
            fs::write(&draft, body).unwrap();
            leave_spec(&home, "s1", 1);
            assert!(carried(&home).is_none(), "{body}");
        }
    }

    #[test]
    fn a_session_with_no_spec_carries_nothing() {
        let (home, _, _) = session("carry-none", "quick-task", None);
        leave_spec(&home, "s1", 1);
        assert!(carried(&home).is_none());
    }

    #[test]
    fn a_dashboard_session_leaves_nothing() {
        let (home, _, handoffs) = session("dashboard", "dashboard", None);
        assert_eq!(leave_brief(&home, &handoffs, "s1", when()).unwrap(), None);
        assert!(!handoffs.exists());
    }

    #[test]
    fn a_skill_that_has_posted_nothing_leaves_nothing() {
        let (home, _, handoffs) = session("blank", "quick-task", None);
        let file = home.join("sessions").join("s1").join("state.json");
        let mut state: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        state["headline"] = Value::Null;
        fs::write(&file, state.to_string()).unwrap();
        assert_eq!(leave_brief(&home, &handoffs, "s1", when()).unwrap(), None);
    }

    #[test]
    fn a_finished_session_leaves_nothing_but_a_paused_one_does() {
        let (home, _, handoffs) = session("finished", "implement", Some("specs/feature"));
        let file = home.join("sessions").join("s1").join("state.json");
        let mut state: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        state["finish"] = serde_json::json!({ "headline": "Phase 5 is built", "dashboard": true });
        fs::write(&file, state.to_string()).unwrap();
        assert_eq!(leave_brief(&home, &handoffs, "s1", when()).unwrap(), None);

        state["finish"] = serde_json::json!({ "headline": "Paused at Phase 5" });
        fs::write(&file, state.to_string()).unwrap();
        assert!(leave_brief(&home, &handoffs, "s1", when())
            .unwrap()
            .is_some());
    }

    #[test]
    fn the_brief_carries_the_agent_activity_and_recent_events() {
        let (home, _project, handoffs) = session("activity", "implement", None);
        let dir = home.join("sessions").join("s1");
        let mut state: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("state.json")).unwrap()).unwrap();
        state["agent"] = serde_json::json!({ "status": "working", "activity": "Spiking Claude's context signal (Task 10.1)" });
        fs::write(dir.join("state.json"), state.to_string()).unwrap();
        fs::write(
            dir.join("events.ndjson"),
            "{\"at\":\"2026-10-23T01:08:47.152Z\",\"type\":\"post\",\"items\":0}\n{\"at\":\"2026-10-23T01:09:00.000Z\",\"type\":\"consume\",\"kind\":\"submit\"}\n",
        )
        .unwrap();

        let id = leave_brief(&home, &handoffs, "s1", when())
            .unwrap()
            .expect("a handoff");
        let doc = fs::read_to_string(handoffs.join(format!("{id}.md"))).unwrap();
        assert!(doc.contains("Doing: Spiking Claude's context signal (Task 10.1)"));
        assert!(doc.contains("## Recent activity\n\n- post (0 items)\n- consume: submit\n"));
    }

    #[test]
    fn a_new_session_told_no_handoff_writes_none() {
        let (home, _, handoffs) = session("declined", "git", None);
        assert_eq!(note_with(&home, &handoffs, "s1", when(), false), None);
        assert!(!handoffs.exists());
    }

    #[test]
    fn a_new_session_told_with_a_handoff_writes_one() {
        let (home, _, handoffs) = session("accepted", "git", None);
        assert_eq!(
            note_with(&home, &handoffs, "s1", when(), true).as_deref(),
            Some(READY_NOTE)
        );
        assert!(handoffs.join("2026-10-21-1405-handoff.md").exists());
    }

    #[test]
    fn the_offer_names_the_skill_and_spec_without_writing() {
        let (home, _, handoffs) = session("offer", "implement-review", Some("specs/feature"));
        let offer = brief_offer(&home, "s1").unwrap().expect("an offer");
        assert_eq!(offer.skill, "plan2code-3-implement-review");
        assert_eq!(offer.label, "Implement + Review");
        assert_eq!(offer.spec.as_deref(), Some("specs/feature"));
        assert!(!handoffs.exists());
    }

    /// The session `name` leaves after `finish`, whose spec is `spec`.
    fn finished_session(
        name: &str,
        workflow: &str,
        spec: Option<&str>,
        finish: Value,
    ) -> (PathBuf, PathBuf, PathBuf) {
        let (home, project, handoffs) = session(name, workflow, spec);
        let file = home.join("sessions").join("s1").join("state.json");
        let mut state: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        state["finish"] = finish;
        fs::write(&file, state.to_string()).unwrap();
        (home, project, handoffs)
    }

    fn record(handoffs: &Path, id: &str) -> Value {
        let text = fs::read_to_string(handoffs.join(format!("{id}.json"))).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    #[test]
    fn a_finished_plan_offers_its_next_step() {
        let (home, _, handoffs) = finished_session(
            "next-offer",
            "plan",
            Some("specs/feature"),
            serde_json::json!({ "headline": "The plan is ready", "command": "/plan2code-2-document specs/feature --web" }),
        );
        let offer = brief_offer(&home, "s1").unwrap().expect("an offer");
        assert_eq!(offer.skill, "plan2code-2-document");
        assert_eq!(offer.label, "Document");
        assert_eq!(offer.finished.as_deref(), Some("Plan"));
        assert_eq!(offer.spec.as_deref(), Some("specs/feature"));
        assert!(!handoffs.exists());
    }

    #[test]
    fn a_finished_plan_leaves_a_handoff_that_starts_document() {
        let (home, _, handoffs) = finished_session(
            "next-brief",
            "plan",
            Some("specs/feature"),
            serde_json::json!({
                "headline": "The plan is ready",
                "body": "Saved to disk.\n\n## Next task\n\nNot this one.",
                "command": "/plan2code-2-document specs/feature",
            }),
        );
        let id = leave_brief(&home, &handoffs, "s1", when())
            .unwrap()
            .expect("a handoff");
        let record = record(&handoffs, &id);
        assert_eq!(record["workflow"], "document");
        assert_eq!(record["title"], "Next: Document on specs/feature");
        assert_eq!(record["skill"], "plan2code-2-document");
        assert_eq!(record["spec"], "specs/feature");
        let doc = fs::read_to_string(handoffs.join(format!("{id}.md"))).unwrap();
        assert!(doc.contains("- Skill: plan2code-1-plan (workflow `plan`)"));
        assert!(doc.contains("## What was finished\n\nThe plan is ready\n"));
        assert!(doc.contains("> Saved to disk."));
        assert!(doc.contains("Next command: `/plan2code-2-document specs/feature`"));
        // The dashboard reads the first Next task heading, so the finish note must not add one.
        assert_eq!(doc.matches("\n## Next task").count(), 1);
        assert!(doc.contains("\n## Next task\n\nContinue with plan2code-2-document"));
    }

    #[test]
    fn a_next_step_on_the_same_skill_is_offered_too() {
        let (home, _, _) = finished_session(
            "next-phase",
            "implement",
            Some("specs/feature"),
            serde_json::json!({ "headline": "Phase 3 is done", "command": "/plan2code-3-implement specs/feature/overview.md" }),
        );
        let offer = brief_offer(&home, "s1").unwrap().expect("an offer");
        assert_eq!(offer.skill, "plan2code-3-implement");
        assert_eq!(offer.finished.as_deref(), Some("Implement"));
    }

    #[test]
    fn the_command_names_the_spec_when_the_session_does_not() {
        let (home, _, _) = finished_session(
            "next-spec",
            "document",
            None,
            serde_json::json!({ "headline": "Written", "command": "/plan2code-3-implement specs/feature/overview.md" }),
        );
        let offer = brief_offer(&home, "s1").unwrap().expect("an offer");
        assert_eq!(offer.spec.as_deref(), Some("specs/feature"));
    }

    #[test]
    fn the_spec_the_command_names_wins_over_the_session_s() {
        let (home, _, _) = finished_session(
            "next-other-spec",
            "plan",
            Some("specs/old"),
            serde_json::json!({ "headline": "Planned", "command": "/plan2code-2-document \"specs/new/overview.md\"" }),
        );
        let offer = brief_offer(&home, "s1").unwrap().expect("an offer");
        assert_eq!(offer.spec.as_deref(), Some("specs/new"));
        // The fresh dashboard preselects the same one.
        assert_eq!(spec_in(&home, "s1").as_deref(), Some("specs/new"));
    }

    #[test]
    fn only_a_build_step_is_handed_the_spec_s_open_task() {
        for (name, command, next) in [
            (
                "next-build",
                "/plan2code-3-implement specs/feature/overview.md",
                "Task 5.1: Create the reader",
            ),
            (
                "next-revise",
                "/plan2code-1b-revise-plan specs/feature",
                "Continue with plan2code-1b-revise-plan",
            ),
        ] {
            let (home, project, handoffs) = finished_session(
                name,
                "revise-plan",
                Some("specs/feature"),
                serde_json::json!({ "headline": "Done", "command": command }),
            );
            let spec = project.join("specs").join("feature");
            fs::create_dir_all(&spec).unwrap();
            fs::write(
                spec.join("overview.md"),
                "- [/] [Phase 5: Restart](./phase-5.md)\n",
            )
            .unwrap();
            fs::write(
                spec.join("phase-5.md"),
                "- [ ] **Task 5.1:** Create the reader\n",
            )
            .unwrap();
            let id = leave_brief(&home, &handoffs, "s1", when())
                .unwrap()
                .expect("a handoff");
            let doc = fs::read_to_string(handoffs.join(format!("{id}.md"))).unwrap();
            assert!(doc.contains(&format!("## Next task\n\n{next}")), "{doc}");

            // The same goes for a step left part way through.
            let file = home.join("sessions").join("s1").join("state.json");
            let mut state: Value =
                serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
            state["finish"] = Value::Null;
            state["workflow"] = Value::from(record(&handoffs, &id)["workflow"].as_str().unwrap());
            fs::write(&file, state.to_string()).unwrap();
            let id = leave_brief(&home, &handoffs, "s1", when())
                .unwrap()
                .expect("a handoff");
            let doc = fs::read_to_string(handoffs.join(format!("{id}.md"))).unwrap();
            assert!(!doc.contains("## What was finished"));
            assert!(doc.contains(&format!("## Next task\n\n{next}")), "{doc}");
        }
    }

    #[test]
    fn a_finished_step_with_no_label_still_offers_its_next_step() {
        let (home, _, handoffs) = finished_session(
            "next-unmapped",
            "test",
            None,
            serde_json::json!({ "headline": "A test found a bug", "command": "/plan2code-diagnose" }),
        );
        let offer = brief_offer(&home, "s1").unwrap().expect("an offer");
        assert_eq!(offer.finished.as_deref(), Some(""));
        let id = leave_brief(&home, &handoffs, "s1", when())
            .unwrap()
            .expect("a handoff");
        assert_eq!(record(&handoffs, &id)["workflow"], "diagnose");
    }

    #[test]
    fn a_finish_with_no_next_skill_offers_nothing() {
        for command in [
            Value::Null,
            Value::from("git commit -m \"fix: x\""),
            Value::from("/plan2code"),
            Value::from("/some-other-skill"),
        ] {
            let (home, _, handoffs) = finished_session(
                "next-none",
                "quick-task",
                None,
                serde_json::json!({ "headline": "Done", "command": command }),
            );
            assert!(brief_offer(&home, "s1").unwrap().is_none(), "{command}");
            assert_eq!(leave_brief(&home, &handoffs, "s1", when()).unwrap(), None);
        }
    }

    #[test]
    fn a_step_part_way_through_or_paused_is_not_finished() {
        let (home, _, _) = session("mid-offer", "implement", Some("specs/feature"));
        assert_eq!(brief_offer(&home, "s1").unwrap().unwrap().finished, None);
        let (home, _, _) = finished_session(
            "paused-offer",
            "plan",
            Some("specs/feature"),
            serde_json::json!({ "headline": "Paused at the questions", "command": "/plan2code-1-plan specs/feature" }),
        );
        let offer = brief_offer(&home, "s1").unwrap().unwrap();
        assert_eq!((offer.label.as_str(), offer.finished), ("Plan", None));
    }

    #[test]
    fn every_mapped_workflow_has_a_label_of_its_own() {
        for workflow in [
            "init",
            "init-update",
            "pathfinder",
            "plan",
            "revise-plan",
            "quick-task",
            "document",
            "implement",
            "implement-review",
            "review",
            "finalize",
            "handoff",
            "git",
            "changelog",
            "xray",
            "diagnose",
        ] {
            assert!(brief::skill_for_workflow(workflow).is_some(), "{workflow}");
            assert_ne!(
                workflow_label(workflow),
                workflow,
                "{workflow} has no label"
            );
        }
    }

    #[test]
    fn there_is_no_offer_where_no_brief_would_be_written() {
        let (home, _, _) = session("offer-dash", "dashboard", None);
        assert!(brief_offer(&home, "s1").unwrap().is_none());

        let (home, _, _) = session("offer-done", "git", None);
        let file = home.join("sessions").join("s1").join("state.json");
        let mut state: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        state["finish"] = serde_json::json!({ "headline": "Pushed 2 commits", "dashboard": true });
        fs::write(&file, state.to_string()).unwrap();
        assert!(brief_offer(&home, "s1").unwrap().is_none());
    }

    #[test]
    fn a_session_that_does_not_exist_is_an_error_not_a_brief() {
        let (home, _, handoffs) = session("missing", "implement", None);
        assert!(leave_brief(&home, &handoffs, "nope", when()).is_err());
    }

    #[test]
    fn a_spec_that_is_not_one_folder_is_left_out_of_the_record() {
        let (home, _, handoffs) = session("badspec", "pathfinder", Some("specs/a/b"));
        let id = leave_brief(&home, &handoffs, "s1", when())
            .unwrap()
            .unwrap();
        let record: Value =
            serde_json::from_str(&fs::read_to_string(handoffs.join(format!("{id}.json"))).unwrap())
                .unwrap();
        assert!(record["spec"].is_null());
    }
}
