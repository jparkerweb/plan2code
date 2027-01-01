//! At most one agent per project folder: start it, end it, restart it (always
//! at once: the app confirms with the person first, so nothing here waits for
//! a quiet moment), and notice when it ends by itself.
//! Knows nothing about Tauri: state changes and output go to one callback.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;

use serde::Serialize;

use crate::agents::{agent_launch_spec, Agent, PermissionMode};
use crate::log;
use crate::pty_host::{PtyHost, StartOptions};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum AgentState {
    Idle,
    Running,
    /// The agent ended without a Restart press, or could not be started.
    Ended {
        reason: String,
    },
}

/// Runs just before a Restart starts the fresh agent, and returns the line the
/// bar shows about it (`None` for no line). Its argument is whether the person
/// asked New Session's confirm for a handoff. It must not call back into the
/// manager: it runs with the manager's state locked.
pub type BeforeFresh = Arc<dyn Fn(bool) -> Option<String> + Send + Sync>;

/// Runs when the Implementation Loop starts a phase's fresh agent: the app
/// forgets the console session it was showing, so the new agent's `open`
/// makes a session of its own. Like `BeforeFresh`, it must not call back into
/// the manager.
pub type ForgetSession = Arc<dyn Fn() + Send + Sync>;

/// Runs once for each agent that ends: by itself, by a stop, or replaced by a
/// fresh agent. It can run with the manager's state locked, so it must return
/// quickly and must not call back into the manager.
pub type Ended = Arc<dyn Fn() + Send + Sync>;

/// What the page needs to draw the bar. `generation` counts the agents started
/// so far: a new number means a fresh agent, so the terminal clears.
#[derive(Clone, Debug, Serialize)]
pub struct AgentSnapshot {
    #[serde(flatten)]
    pub state: AgentState,
    pub kind: Option<String>,
    pub generation: u64,
    /// The running (or last started) agent's permission mode, so the bar's
    /// note can name it instead of assuming bypass.
    pub mode: Option<PermissionMode>,
    /// The model the agent was started on, shown beside its name. `None` when
    /// it runs on its own default, which the app cannot know.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The effort the agent was started with, when its kind takes one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// What the last Restart left for the dashboard, for the bar.
    #[serde(rename = "briefNote", skip_serializing_if = "Option::is_none")]
    pub brief_note: Option<String>,
}

pub enum AgentEvent {
    Output(Vec<u8>),
    State(AgentSnapshot),
}

/// Receives events from several threads. State events are sent while the
/// manager holds its lock, so a sink must not call back into the manager.
pub type Sink = Arc<dyn Fn(AgentEvent) + Send + Sync>;

struct Running {
    host: Arc<PtyHost>,
}

/// What a Restart starts again, besides the brief: the agent, its model and
/// effort (when it has one), and its permission mode. Restart reuses this
/// whole, unchanged choice (Task 9.6).
#[derive(Clone)]
struct StartChoice {
    kind: Agent,
    model: Option<String>,
    effort: Option<String>,
    mode: PermissionMode,
}

/// Recent output from the current generation is kept bounded, so a page
/// reload or a fresh output channel can redraw the screen instead of staying
/// blank. About enough for a full screen redraw with some headroom, never
/// the whole scrollback.
const REPLAY_LIMIT: usize = 256 * 1024;

/// Appends `bytes` to `replay`, dropping from the front (the oldest) when
/// that would put it over `limit`: the tail, what a redraw actually needs,
/// is always what is kept.
fn append_replay(replay: &mut Vec<u8>, bytes: &[u8], limit: usize) {
    replay.extend_from_slice(bytes);
    if replay.len() > limit {
        let excess = replay.len() - limit;
        replay.drain(..excess);
    }
}

struct Inner {
    state: AgentState,
    running: Option<Running>,
    /// What a Restart starts again: the choice and its brief (the prompt a
    /// restart runs again, never a transient first prompt).
    last_start: Option<(StartChoice, Option<String>)>,
    /// The choice the last `stop` took from `last_start`, for `offer_restart`.
    stopped: Option<StartChoice>,
    size: (u16, u16),
    brief_note: Option<String>,
    /// Cleared when a fresh agent starts; see `REPLAY_LIMIT`.
    replay: Vec<u8>,
}

struct Shared {
    folder: PathBuf,
    sink: Sink,
    before_fresh: Mutex<Option<BeforeFresh>>,
    forget_session: Mutex<Option<ForgetSession>>,
    ended: Mutex<Option<Ended>>,
    /// Environment every agent this manager starts gets, on top of its own:
    /// the in-app signal that sends the agent's console pages to this window.
    extra_env: Mutex<Vec<(String, String)>>,
    /// Bumped for every agent started. Output and exits from an older agent
    /// compare against it and are dropped.
    generation: AtomicU64,
    /// The threads that wait for each agent's end and finish the process group
    /// of one the app replaced, so a stop can wait for them.
    #[cfg(unix)]
    ends: Mutex<Vec<thread::JoinHandle<()>>>,
    inner: Mutex<Inner>,
}

pub struct AgentManager {
    shared: Arc<Shared>,
}

fn lock(inner: &Mutex<Inner>) -> MutexGuard<'_, Inner> {
    // A panic in another thread must not take the whole app's agent control down.
    inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl AgentManager {
    pub fn new(folder: PathBuf, sink: Sink) -> AgentManager {
        AgentManager {
            shared: Arc::new(Shared {
                folder,
                sink,
                before_fresh: Mutex::new(None),
                forget_session: Mutex::new(None),
                ended: Mutex::new(None),
                extra_env: Mutex::new(Vec::new()),
                generation: AtomicU64::new(0),
                #[cfg(unix)]
                ends: Mutex::new(Vec::new()),
                inner: Mutex::new(Inner {
                    state: AgentState::Idle,
                    running: None,
                    last_start: None,
                    stopped: None,
                    size: (80, 24),
                    brief_note: None,
                    replay: Vec::new(),
                }),
            }),
        }
    }

    pub fn folder(&self) -> &PathBuf {
        &self.shared.folder
    }

    /// Run `hook` before every Restart starts its fresh agent.
    pub fn set_before_fresh(&self, hook: BeforeFresh) {
        if let Ok(mut slot) = self.shared.before_fresh.lock() {
            *slot = Some(hook);
        }
    }

    /// Run `hook` whenever the loop starts a phase's fresh agent (`start_fresh`
    /// and `forget_session`).
    pub fn set_forget_session(&self, hook: ForgetSession) {
        if let Ok(mut slot) = self.shared.forget_session.lock() {
            *slot = Some(hook);
        }
    }

    /// Run `hook` once for every agent that ends (see `Ended`).
    pub fn set_ended(&self, hook: Ended) {
        if let Ok(mut slot) = self.shared.ended.lock() {
            *slot = Some(hook);
        }
    }

    /// Make the app forget the console session it follows, so the next agent's
    /// `open` starts a new one.
    pub fn forget_session(&self) {
        self.shared.forget();
    }

    /// Give every agent started from now on these variables (replacing any set before).
    pub fn set_env(&self, env: Vec<(String, String)>) {
        if let Ok(mut slot) = self.shared.extra_env.lock() {
            *slot = env;
        }
    }

    /// Start `kind` (built-in or custom) on `model`, `effort` and `mode`, with `brief` (`None` is
    /// the placeholder brief: the plain `/plan2code` prompt, which opens the
    /// dashboard). A second start while an agent runs is refused. Restart
    /// reuses this exact choice, so a later call replaces it for good.
    pub fn start(
        &self,
        kind: Agent,
        model: Option<String>,
        effort: Option<String>,
        mode: PermissionMode,
        brief: Option<String>,
    ) -> Result<(), String> {
        let prompt = brief
            .clone()
            .unwrap_or_else(|| kind.default_prompt().to_string());
        self.begin(
            StartChoice {
                kind,
                model,
                effort,
                mode,
            },
            brief,
            prompt,
            None,
            Vec::new(),
        )
    }

    /// Like `start`, but `prompt` is this launch's first prompt alone: a later
    /// Restart still opens the placeholder brief (the dashboard), it does not
    /// run `prompt` again. The loop's own agent starts take this path, so a
    /// phase prompt never becomes the brief a New Session repeats.
    pub fn start_transient(
        &self,
        kind: Agent,
        model: Option<String>,
        effort: Option<String>,
        mode: PermissionMode,
        prompt: String,
    ) -> Result<(), String> {
        self.begin(
            StartChoice {
                kind,
                model,
                effort,
                mode,
            },
            None,
            prompt,
            None,
            Vec::new(),
        )
    }

    /// `start_transient` for a loop session after the agent was stopped: the
    /// stored launch choice is `launch` (so a later New Session or phase runs on
    /// it), while this one launch adds `extra_env` and, with `on`, runs on that
    /// model and effort.
    pub fn start_transient_on(
        &self,
        launch: (Agent, Option<String>, Option<String>, PermissionMode),
        prompt: String,
        on: Option<(String, Option<String>)>,
        extra_env: Vec<(String, String)>,
    ) -> Result<(), String> {
        let (kind, model, effort, mode) = launch;
        let on = on.map(|(model, effort)| StartChoice {
            kind: kind.clone(),
            model: Some(model),
            effort,
            mode,
        });
        self.begin(
            StartChoice {
                kind,
                model,
                effort,
                mode,
            },
            None,
            prompt,
            on,
            extra_env,
        )
    }

    /// `start` and `start_transient` behind one door: remember `choice` with
    /// `restart_brief` (what a later Restart runs again), then spawn the agent
    /// on `first_prompt`, which is not always the same string.
    fn begin(
        &self,
        choice: StartChoice,
        restart_brief: Option<String>,
        first_prompt: String,
        launch_choice: Option<StartChoice>,
        launch_env: Vec<(String, String)>,
    ) -> Result<(), String> {
        let mut inner = lock(&self.shared.inner);
        if inner.state == AgentState::Running {
            return Err("an agent is already running for this project".to_string());
        }
        inner.brief_note = None;
        let previous = inner.last_start.replace((choice, restart_brief));
        match self
            .shared
            .spawn(&mut inner, first_prompt, launch_choice, launch_env)
        {
            Ok(()) => Ok(()),
            Err(e) => {
                // A start that never ran must not take away what Restart would
                // have started again.
                inner.last_start = previous;
                Err(e)
            }
        }
    }

    /// Start a fresh agent on the stored launch choice with `prompt` as its
    /// only first prompt: the Implementation Loop's way to begin a phase. A
    /// running agent is killed first (the same path as Restart), but without
    /// Restart's brief note; the app still forgets the console session, so
    /// the new agent's `open` makes a new one. An agent that ended, or never
    /// ran, starts directly. Needs a launch choice from an earlier start.
    /// `prompt` belongs to this launch alone: the stored brief stays what it
    /// was, so a later New Session still opens the dashboard, not this
    /// prompt again.
    pub fn start_fresh(&self, prompt: String) -> Result<(), String> {
        self.fresh(prompt, None, Vec::new())
    }

    /// Like `start_fresh`, with `extra_env` added to the agent's environment for
    /// this launch alone and, with `on`, that model and effort: the loop's way
    /// to start a phase. The agent kind and permission mode
    /// stay the stored launch choice's, and the stored choice itself is never
    /// written, so a later `start_fresh`, New Session or Restart runs on the
    /// original model and effort without `extra_env`.
    pub fn start_phase_on(
        &self,
        prompt: String,
        on: Option<(String, Option<String>)>,
        extra_env: Vec<(String, String)>,
    ) -> Result<(), String> {
        let stored = lock(&self.shared.inner)
            .last_start
            .as_ref()
            .map(|(choice, _)| choice.clone())
            .ok_or("no agent has been started")?;
        let choice = on.map(|(model, effort)| StartChoice {
            model: Some(model),
            effort,
            ..stored
        });
        self.fresh(prompt, choice, extra_env)
    }

    /// The kill-then-spawn body `start_fresh` and `start_phase_on` share.
    fn fresh(
        &self,
        prompt: String,
        choice: Option<StartChoice>,
        extra_env: Vec<(String, String)>,
    ) -> Result<(), String> {
        let mut inner = lock(&self.shared.inner);
        if inner.last_start.is_none() {
            return Err("no agent has been started".to_string());
        }
        inner.brief_note = None;
        self.shared.forget();
        if inner.state == AgentState::Running {
            self.shared.generation.fetch_add(1, Ordering::SeqCst);
            if let Some(old) = inner.running.take() {
                let _ = old.host.kill();
                self.shared.ended();
            }
        }
        match self.shared.spawn(&mut inner, prompt, choice, extra_env) {
            Ok(()) => Ok(()),
            Err(e) => {
                inner.state = AgentState::Ended {
                    reason: format!("could not start the agent: {e}"),
                };
                self.shared.emit(&inner);
                Err(e)
            }
        }
    }

    /// The stored launch choice: agent, model, effort and permission mode.
    pub fn launch_choice(&self) -> Option<(Agent, Option<String>, Option<String>, PermissionMode)> {
        lock(&self.shared.inner)
            .last_start
            .as_ref()
            .map(|(choice, _)| {
                (
                    choice.kind.clone(),
                    choice.model.clone(),
                    choice.effort.clone(),
                    choice.mode,
                )
            })
    }

    pub fn snapshot(&self) -> AgentSnapshot {
        self.shared.snapshot(&lock(&self.shared.inner))
    }

    /// The current generation's recent output, for a page that just mounted
    /// (a reload or a fresh window) to redraw instead of staying blank.
    pub fn replay(&self) -> Vec<u8> {
        lock(&self.shared.inner).replay.clone()
    }

    /// The model and effort the current (or last) start chose, the same two
    /// `snapshot` sends to the bar; a test uses this to confirm Restart keeps
    /// them unchanged.
    pub fn model_and_effort(&self) -> (Option<String>, Option<String>) {
        match &lock(&self.shared.inner).last_start {
            Some((choice, _)) => (choice.model.clone(), choice.effort.clone()),
            None => (None, None),
        }
    }

    pub fn is_active(&self) -> bool {
        lock(&self.shared.inner).state == AgentState::Running
    }

    /// The running agent's process id (its process group's on macOS and
    /// Linux), or `None` when none runs or on Windows.
    pub fn process_id(&self) -> Option<u32> {
        lock(&self.shared.inner)
            .running
            .as_ref()
            .and_then(|r| r.host.process_id())
    }

    pub fn input(&self, bytes: &[u8]) -> Result<(), String> {
        let host = lock(&self.shared.inner)
            .running
            .as_ref()
            .map(|r| Arc::clone(&r.host));
        match host {
            Some(host) => host.write(bytes),
            None => Ok(()),
        }
    }

    /// The terminal changed size. Remembered, so a fresh agent starts at it.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        let mut inner = lock(&self.shared.inner);
        inner.size = (cols, rows);
        match &inner.running {
            Some(running) => running.host.resize(cols, rows),
            None => Ok(()),
        }
    }

    /// Kill the agent (if any) and start a fresh one on the same brief, at
    /// once, whatever it is doing. The app asks the person to confirm before
    /// calling this: there is no in-between "waiting" state here, because the
    /// agent's own output (status lines, a spinner) never truly goes quiet, so
    /// a "wait for it to finish" rule would wait forever in practice. Restart
    /// also answers an ended agent, where nothing is lost by it. `leave_brief`
    /// is the person's answer to whether a handoff is left for the dashboard;
    /// it reaches the before-fresh hook.
    pub fn restart(&self, leave_brief: bool) -> Result<(), String> {
        let mut inner = lock(&self.shared.inner);
        if inner.state == AgentState::Idle {
            return Err("no agent has been started".to_string());
        }
        let restarted = self.shared.replace(&mut inner, leave_brief);
        if let Err(error) = &restarted {
            self.shared
                .never_started(&mut inner, format!("could not start the agent: {error}"));
        }
        restarted
    }

    /// Change agent: end the agent and start one on a new choice, on the
    /// dashboard. Like Restart it runs the brief hook with `leave_brief`, and
    /// a later Restart runs the new choice. A start that fails leaves the
    /// earlier choice in place, so New Session brings that agent back.
    pub fn change(
        &self,
        kind: Agent,
        model: Option<String>,
        effort: Option<String>,
        mode: PermissionMode,
        leave_brief: bool,
    ) -> Result<(), String> {
        let mut inner = lock(&self.shared.inner);
        if inner.state == AgentState::Idle {
            return Err("no agent has been started".to_string());
        }
        let target = kind.id().to_string();
        let choice = StartChoice {
            kind,
            model,
            effort,
            mode,
        };
        let previous = inner.last_start.replace((choice, None));
        let changed = self.shared.replace(&mut inner, leave_brief);
        if let Err(error) = &changed {
            // Say it under the choice a Restart will start, not the one that failed.
            inner.last_start = previous;
            self.shared
                .never_started(&mut inner, format!("could not switch to {target}: {error}"));
        }
        changed
    }

    /// End the agent for good (quitting). Nothing starts afterwards, and the
    /// agent's process, with what is left of its process group on macOS and
    /// Linux, is gone when this returns. So is the group of an agent replaced
    /// a moment before, whose grace may still be running. Only `offer_restart`
    /// can bring its launch choice back.
    pub fn stop(&self) {
        let host = {
            let mut inner = lock(&self.shared.inner);
            // Older agents' output and exits stop counting from here.
            self.shared.generation.fetch_add(1, Ordering::SeqCst);
            let host = inner.running.take().map(|r| r.host);
            inner.state = AgentState::Idle;
            if let Some((choice, _)) = inner.last_start.take() {
                inner.stopped = Some(choice);
            }
            self.shared.emit(&inner);
            host
        };
        if let Some(host) = host {
            let _ = host.kill();
            let _ = host.wait();
            // The app may exit right after, before `kill`'s own grace runs out.
            host.end_group();
            self.shared.ended();
        }
        #[cfg(unix)]
        self.shared.finish_ends();
    }

    /// Offer the agent a `stop` ended for New Session again, on the launch
    /// choice it had, with `reason` for the bar: the dashboard a loop's end
    /// screen opens has no agent behind it, nor has the page a loop leaves up
    /// when it ends before opening one of its own, and an idle manager gives
    /// the person no way to start one. Nothing starts here. False, and nothing
    /// changes, when an agent is there already or none was ever stopped.
    pub fn offer_restart(&self, reason: &str) -> bool {
        let mut inner = lock(&self.shared.inner);
        if inner.state != AgentState::Idle {
            return false;
        }
        let Some(choice) = inner.stopped.take() else {
            return false;
        };
        inner.last_start = Some((choice, None));
        // The bar puts the reason inside a sentence of its own.
        inner.state = AgentState::Ended {
            reason: reason.trim_end_matches('.').to_string(),
        };
        self.shared.emit(&inner);
        true
    }
}

impl Drop for AgentManager {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Shared {
    fn snapshot(&self, inner: &Inner) -> AgentSnapshot {
        AgentSnapshot {
            state: inner.state.clone(),
            kind: inner
                .last_start
                .as_ref()
                .map(|(choice, _)| choice.kind.id().to_string()),
            mode: inner.last_start.as_ref().map(|(choice, _)| choice.mode),
            model: inner
                .last_start
                .as_ref()
                .and_then(|(choice, _)| choice.model.clone()),
            effort: inner
                .last_start
                .as_ref()
                .and_then(|(choice, _)| choice.effort.clone()),
            generation: self.generation.load(Ordering::SeqCst),
            brief_note: inner.brief_note.clone(),
        }
    }

    fn forget(&self) {
        let hook = self
            .forget_session
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(run) = hook {
            run();
        }
    }

    /// An agent ended: run the `ended` hook, if one is set.
    fn ended(&self) {
        let hook = self.ended.lock().ok().and_then(|slot| slot.clone());
        if let Some(run) = hook {
            run();
        }
    }

    /// Keep an agent's end thread, so `finish_ends` can wait for it; threads
    /// already done are let go.
    #[cfg(unix)]
    fn keep_end(&self, end: thread::JoinHandle<()>) {
        let mut ends = self
            .ends
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ends.retain(|kept| !kept.is_finished());
        ends.push(end);
    }

    /// Wait until every agent started here has ended and the process group of
    /// each one the app stopped or replaced is gone: the app may exit straight
    /// after, which would cut a replaced agent's grace short.
    #[cfg(unix)]
    fn finish_ends(&self) {
        let ends = std::mem::take(
            &mut *self
                .ends
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );
        for end in ends {
            let _ = end.join();
        }
    }

    fn emit(&self, inner: &Inner) {
        (self.sink)(AgentEvent::State(self.snapshot(inner)));
    }

    /// Start the agent in `inner.last_start` on `prompt` and watch for it to
    /// end. `prompt` is this launch's first prompt: the stored brief for a
    /// start or a Restart, or a transient one (`start_fresh`,
    /// `start_transient`) that a Restart must not repeat.
    ///
    /// `choice_override` runs this launch on another choice than the stored
    /// one (which it never replaces), and `launch_env` is added to the
    /// process env after the manager's own; both are empty for every caller
    /// but the loop's phase start.
    fn spawn(
        self: &Arc<Self>,
        inner: &mut Inner,
        prompt: String,
        choice_override: Option<StartChoice>,
        launch_env: Vec<(String, String)>,
    ) -> Result<(), String> {
        let choice = match choice_override {
            Some(choice) => choice,
            None => {
                inner
                    .last_start
                    .clone()
                    .ok_or("no agent has been started")?
                    .0
            }
        };
        let mut spec = agent_launch_spec(
            &choice.kind,
            &self.folder,
            choice.model.as_deref(),
            choice.effort.as_deref(),
            choice.mode,
            &prompt,
        );
        if let Ok(extra) = self.extra_env.lock() {
            spec.env.extend(extra.iter().cloned());
        }
        spec.env.extend(launch_env);
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;

        let on_output = {
            let shared = Arc::clone(self);
            move |bytes: Vec<u8>| {
                // Taking the lock here, briefly, keeps this behind the state
                // change that announces its agent (`spawn`'s caller holds the
                // lock until it has emitted), so the page clears its screen
                // before the banner. It is released before the send below,
                // which can be slow, so typing (`input`) is never stuck
                // behind a flood of output.
                let stale = {
                    let mut in_order = lock(&shared.inner);
                    if shared.generation.load(Ordering::SeqCst) != generation {
                        true
                    } else {
                        append_replay(&mut in_order.replay, &bytes, REPLAY_LIMIT);
                        false
                    }
                };
                if stale {
                    return;
                }
                (shared.sink)(AgentEvent::Output(bytes));
            }
        };
        let host = Arc::new(PtyHost::start(
            StartOptions {
                program: spec.program,
                args: spec.args,
                env: spec.env,
                cwd: Some(spec.cwd),
                cols: inner.size.0,
                rows: inner.size.1,
            },
            on_output,
        )?);

        inner.running = Some(Running {
            host: Arc::clone(&host),
        });
        inner.state = AgentState::Running;
        // A fresh agent starts on a clean screen; its replay must too.
        inner.replay.clear();
        self.emit(inner);

        let shared = Arc::clone(self);
        let end = thread::spawn(move || {
            let reason = match host.wait_described() {
                Ok((_, Some(signal))) => format!("{SIGNAL_REASON} ({signal})"),
                Ok((code, None)) => format!("exited with code {code}"),
                Err(e) => format!("stopped: {e}"),
            };
            // Only an agent the app stopped or replaced takes its process
            // group with it. One that ended by itself leaves its group alone,
            // so work the person asked it to leave running survives.
            if !shared.on_exit(generation, reason) {
                host.end_group();
            }
        });
        #[cfg(unix)]
        self.keep_end(end);
        #[cfg(not(unix))]
        drop(end);
        Ok(())
    }

    /// Kill the running agent (if any) and start a fresh one on the same
    /// brief. A fresh agent that cannot start leaves the state `Ended`.
    fn replace(self: &Arc<Self>, inner: &mut Inner, leave_brief: bool) -> Result<(), String> {
        // Bumping the generation first drops whatever the old agent still says.
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(old) = inner.running.take() {
            let _ = old.host.kill();
            self.ended();
        }
        let hook = self.before_fresh.lock().ok().and_then(|slot| slot.clone());
        inner.brief_note = hook.and_then(|run| run(leave_brief));
        let prompt = inner
            .last_start
            .as_ref()
            .map(|(choice, brief)| {
                brief
                    .clone()
                    .unwrap_or_else(|| choice.kind.default_prompt().to_string())
            })
            .ok_or("no agent has been started")?;
        self.spawn(inner, prompt, None, Vec::new())
    }

    /// A replacement that could not start leaves no agent: tell the page why.
    fn never_started(&self, inner: &mut Inner, reason: String) {
        inner.state = AgentState::Ended { reason };
        self.emit(inner);
    }

    /// The agent's process ended. Stale if a newer agent has replaced it, or
    /// the app stopped it. True when it ended by itself (not stale).
    fn on_exit(self: &Arc<Self>, generation: u64, reason: String) -> bool {
        let mut inner = lock(&self.inner);
        if self.generation.load(Ordering::SeqCst) != generation {
            return false;
        }
        inner.running = None;
        // Ended on its own: say why and start nothing. A signal nobody here
        // sent (stop and Restart move the generation on first) also goes to
        // the log, since the bar's reason is gone once a new agent starts.
        if let Some((choice, _)) = &inner.last_start {
            if let Some(line) = exit_log_line(choice.kind.id(), &reason) {
                log::line(&line);
            }
        }
        inner.state = AgentState::Ended { reason };
        self.emit(&inner);
        // Still locked: no fresh agent can start, and announce, before the
        // hook has taken what this one left.
        self.ended();
        true
    }
}

/// How the bar's reason starts for an agent a signal ended.
const SIGNAL_REASON: &str = "was ended by a signal";

/// The log line for an agent's end, from its id and the bar's reason: only
/// an end by a signal gets one, since an exit code is the agent's own word.
fn exit_log_line(agent: &str, reason: &str) -> Option<String> {
    reason
        .starts_with(SIGNAL_REASON)
        .then(|| format!("plan2code: the agent {agent} {reason}"))
}

#[cfg(test)]
mod replay_tests {
    use super::*;

    #[test]
    fn under_the_limit_keeps_everything() {
        let mut replay = b"hello ".to_vec();
        append_replay(&mut replay, b"world", 20);
        assert_eq!(replay, b"hello world");
    }

    #[test]
    fn over_the_limit_drops_the_oldest_bytes_and_keeps_the_tail() {
        let mut replay = b"0123456789".to_vec();
        append_replay(&mut replay, b"ABCDE", 10);
        // 15 bytes written, a 10-byte limit: the oldest 5 ("01234") are gone.
        assert_eq!(replay, b"56789ABCDE");
        assert_eq!(replay.len(), 10);
    }

    #[test]
    fn a_single_write_longer_than_the_limit_keeps_only_its_own_tail() {
        let mut replay = Vec::new();
        append_replay(&mut replay, b"0123456789", 4);
        assert_eq!(replay, b"6789");
    }
}

#[cfg(test)]
mod exit_log_tests {
    use super::*;

    #[test]
    fn a_signal_gives_a_line_naming_the_agent_and_the_signal() {
        let reason = format!("{SIGNAL_REASON} (Killed: 9)");
        let line = exit_log_line("claude", &reason).expect("a signal is logged");
        assert!(line.contains("claude"), "{line}");
        assert!(line.contains("Killed: 9"), "{line}");
        assert!(line.starts_with("plan2code: "), "{line}");
    }

    #[test]
    fn an_exit_code_or_a_failed_wait_gives_no_line() {
        assert_eq!(exit_log_line("claude", "exited with code 0"), None);
        assert_eq!(exit_log_line("claude", "exited with code 1"), None);
        assert_eq!(exit_log_line("claude", "stopped: wait failed"), None);
    }
}
