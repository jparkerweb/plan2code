//! SIGTERM (a plain `kill`), SIGINT (Ctrl+C) and SIGHUP (the terminal closed) end a process at
//! once by default, so the app's quit cleanup never ran and the consoles its agents had opened
//! kept running. Here they are caught instead and handed to a thread of its own, which runs the
//! cleanup it was given, once. The handler only writes one byte to a pipe, which a signal handler
//! may safely do; the thread does the work.
//! A second SIGTERM or SIGINT ends the process at once, so a cleanup that stalls never leaves a
//! plain `kill` unable to end the app. A repeated SIGHUP does not: closing a terminal can send it
//! twice at once, from the shell and from the terminal itself, and the commands the cleanup runs
//! ignore it too.
//! Unix only: Windows has none of these to catch.

use std::io;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

/// The signals that run the cleanup.
const SIGNALS: [libc::c_int; 3] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP];

static INSTALLED: AtomicBool = AtomicBool::new(false);
static CAUGHT: AtomicBool = AtomicBool::new(false);
static WRITE_END: AtomicI32 = AtomicI32::new(-1);

#[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
unsafe fn errno() -> *mut libc::c_int {
    libc::__error()
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn errno() -> *mut libc::c_int {
    libc::__errno_location()
}

extern "C" fn on_signal(signal: libc::c_int) {
    if CAUGHT.swap(true, Ordering::SeqCst) {
        if signal != libc::SIGHUP {
            // SAFETY: raise is async-signal-safe. SA_RESETHAND has put this signal's default
            // action back, so it ends the process as the handler returns.
            unsafe { libc::raise(signal) };
        }
        return;
    }
    let fd = WRITE_END.load(Ordering::Relaxed);
    if fd < 0 {
        return;
    }
    let byte = 1u8;
    // SAFETY: write is async-signal-safe, and the end is non-blocking, so it never hangs the
    // handler. errno is put back, since the code the signal interrupted may be about to read it.
    unsafe {
        let saved = *errno();
        libc::write(fd, (&byte as *const u8).cast(), 1);
        *errno() = saved;
    }
}

fn last_error(what: &str) -> io::Error {
    let error = io::Error::last_os_error();
    io::Error::new(error.kind(), format!("{what}: {error}"))
}

/// Runs `cleanup` on a thread of its own the first time the process gets SIGTERM, SIGINT or
/// SIGHUP, instead of the process ending there; a second SIGTERM or SIGINT ends it. A signal the
/// process was started with ignored (`nohup` ignores SIGHUP) stays ignored. Once per process: a
/// second call is an error and changes nothing.
pub fn on_terminate(cleanup: impl FnOnce() + Send + 'static) -> io::Result<()> {
    if INSTALLED.swap(true, Ordering::SeqCst) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "the signal handler is already installed",
        ));
    }
    let mut ends = [0; 2];
    // SAFETY: pipe fills the two-element array it is given.
    if unsafe { libc::pipe(ends.as_mut_ptr()) } != 0 {
        return Err(last_error("pipe"));
    }
    let [read_end, write_end] = ends;
    // SAFETY: fcntl on the two descriptors just made. Close-on-exec keeps them out of the
    // agents and consoles the app starts.
    unsafe {
        libc::fcntl(read_end, libc::F_SETFD, libc::FD_CLOEXEC);
        libc::fcntl(write_end, libc::F_SETFD, libc::FD_CLOEXEC);
        let flags = libc::fcntl(write_end, libc::F_GETFL);
        libc::fcntl(write_end, libc::F_SETFL, flags | libc::O_NONBLOCK);
    }
    WRITE_END.store(write_end, Ordering::SeqCst);
    std::thread::Builder::new()
        .name("quit-signal".into())
        .spawn(move || {
            let mut byte = 0u8;
            loop {
                // SAFETY: a one-byte read into a local; it blocks until the handler writes.
                let read = unsafe { libc::read(read_end, (&mut byte as *mut u8).cast(), 1) };
                if read == 1 {
                    break;
                }
                if read < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                // The pipe failed: no cleanup can be signalled any more, so none runs.
                return;
            }
            // For the commands the cleanup runs, which start with this process's ignored signals:
            // a repeated SIGHUP would end one before it has done its work.
            // SAFETY: ignoring a signal installs no handler.
            unsafe { libc::signal(libc::SIGHUP, libc::SIG_IGN) };
            cleanup();
        })?;
    for signal in SIGNALS {
        // SAFETY: a zeroed sigaction is a valid one to read the current action into, and, with the
        // handler set and an empty mask, to install. SA_RESTART resumes the calls the signal
        // interrupts elsewhere in the app, and SA_RESETHAND puts the default action back once the
        // handler has run, so a second one ends the app; SIGHUP goes without it.
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            if libc::sigaction(signal, std::ptr::null(), &mut action) != 0 {
                return Err(last_error("sigaction"));
            }
            if action.sa_sigaction == libc::SIG_IGN {
                continue;
            }
            action = std::mem::zeroed();
            action.sa_sigaction = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
            action.sa_flags = libc::SA_RESTART;
            if signal != libc::SIGHUP {
                action.sa_flags |= libc::SA_RESETHAND;
            }
            libc::sigemptyset(&mut action.sa_mask);
            if libc::sigaction(signal, &action, std::ptr::null_mut()) != 0 {
                return Err(last_error("sigaction"));
            }
        }
    }
    Ok(())
}
