use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, WebviewWindow};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
    },
    ProcessFailedEventHandler,
};

#[derive(Clone, Copy, Debug)]
pub enum Input {
    Exit,
    Hung,
    Deadline,
    Hotkey,
    Ready,
    Pong,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Action {
    None,
    Ping,
    Reload,
    Toggle,
}

#[derive(Clone, Copy, Default, Debug)]
enum Phase {
    #[default]
    Ready,
    Checking(Instant),
    Reloading(Instant),
    Failed,
}

#[derive(Default)]
struct Recovery {
    phase: Phase,
    last_attempt: Option<Instant>,
    automatic: u8,
}

impl Recovery {
    fn transition(&mut self, input: Input, now: Instant) -> Action {
        const RETRY: Duration = Duration::from_secs(10);
        match input {
            Input::Ready => {
                self.phase = Phase::Ready;
                return Action::None;
            }
            Input::Pong => {
                if matches!(self.phase, Phase::Checking(_)) {
                    self.phase = Phase::Ready;
                }
                return Action::None;
            }
            Input::Deadline if !matches!(self.phase, Phase::Checking(_)) => return Action::None,
            Input::Hotkey if matches!(self.phase, Phase::Checking(start) if now.duration_since(start) < Duration::from_secs(5)) => {
                return Action::None
            }
            Input::Hotkey if matches!(self.phase, Phase::Ready) => return Action::Toggle,
            Input::Hung => match self.phase {
                Phase::Checking(since) if now.duration_since(since) < Duration::from_secs(3) => {
                    return Action::None
                }
                Phase::Checking(_) => {}
                Phase::Reloading(_) | Phase::Failed => return Action::None,
                _ => {
                    self.phase = Phase::Checking(now);
                    return Action::Ping;
                }
            },
            _ => {}
        }
        if matches!(self.phase, Phase::Reloading(start) if now.duration_since(start) < RETRY) {
            return Action::None;
        }
        let manual = matches!(input, Input::Hotkey);
        let gap = if manual {
            RETRY
        } else {
            Duration::from_secs(60)
        };
        if (!manual && self.automatic >= 3)
            || self
                .last_attempt
                .is_some_and(|last| now.duration_since(last) < gap)
        {
            self.phase = Phase::Failed;
            return Action::None;
        }
        if !manual {
            self.automatic += 1;
        }
        self.phase = Phase::Reloading(now);
        self.last_attempt = Some(now);
        Action::Reload
    }
}

static STATE: Mutex<Recovery> = Mutex::new(Recovery {
    phase: Phase::Ready,
    last_attempt: None,
    automatic: 0,
});

#[tauri::command]
pub fn ui_ready(probe: bool) {
    if let Ok(mut state) = STATE.lock() {
        state.transition(
            if probe { Input::Pong } else { Input::Ready },
            Instant::now(),
        );
    }
}

pub fn handle(app: &tauri::AppHandle, event: Input, timer: &mut super::win::ProbeTimer) {
    let action = match STATE.lock() {
        Ok(mut state) => state.transition(event, Instant::now()),
        Err(_) => return,
    };
    match action {
        Action::Toggle => {
            let _ = app.emit(super::HOTKEY_EVENT, ());
        }
        Action::Ping => {
            timer.arm();
            let _ = app.emit("relay://ping", ());
        }
        Action::Reload => {
            timer.cancel();
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.reload();
            }
        }
        Action::None => {}
    }
}

pub fn install(window: &WebviewWindow, bridge: super::BridgeSignal) -> tauri::Result<()> {
    window.with_webview(move |view| {
        // Only post to the bridge here. WebView2 callbacks cannot re-enter the control.
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            unsafe { args.ProcessFailedKind(&mut kind)? };
            let hung = match kind {
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => false,
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => true,
                _ => return Ok(()),
            };
            if let Some(tid) = bridge.tid.lock().ok().and_then(|tid| *tid) {
                super::win::signal_renderer(tid, hung);
            }
            Ok(())
        }));
        let mut token = 0;
        let result = unsafe {
            view.controller()
                .CoreWebView2()
                .and_then(|wv| wv.add_ProcessFailed(&handler, &mut token))
        };
        if let Err(error) = result {
            eprintln!("Relay WebView2 recovery: {error}");
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn steps(cases: &[(u64, Input, Action)]) {
        let mut recovery = Recovery::default();
        let t = Instant::now();
        for &(seconds, input, expected) in cases {
            assert_eq!(
                recovery.transition(input, t + Duration::from_secs(seconds)),
                expected,
                "{seconds} {input:?}"
            );
        }
    }
    #[test]
    fn transient_hangs_get_a_probe_but_persistent_hangs_recover() {
        use Action::*;
        use Input::*;
        steps(&[
            (0, Hung, Ping),
            (1, Pong, None),
            (5, Hung, Ping),
            (6, Hung, None),
            (10, Hung, Reload),
            (11, Pong, None),
            (11, Hotkey, None),
            (12, Ready, None),
            (13, Hotkey, Toggle),
        ]);
        steps(&[
            (0, Hung, Ping),
            (21, Hung, Reload),
            (22, Ready, None),
            (24, Hotkey, Toggle),
        ]);
    }
    #[test]
    fn one_unanswered_ping_is_enough_and_a_late_timer_is_harmless() {
        use Action::*;
        use Input::*;
        steps(&[
            (0, Hung, Ping),
            (1, Hotkey, None),
            (5, Deadline, Reload),
            (6, Deadline, None),
        ]);
        steps(&[
            (0, Hung, Ping),
            (4, Pong, None),
            (5, Deadline, None),
            (6, Hotkey, Toggle),
        ]);
        steps(&[(0, Hung, Ping), (10, Hotkey, Reload), (11, Deadline, None)]);
    }
    #[test]
    fn restart_storms_are_bounded_and_manual_recovery_remains_possible() {
        use Action::*;
        use Input::*;
        steps(&[
            (0, Exit, Reload),
            (1, Hotkey, None),
            (2, Exit, None),
            (9, Hotkey, None),
            (10, Hotkey, Reload),
            (11, Ready, None),
            (12, Exit, None),
            (13, Hotkey, None),
            (20, Hotkey, Reload),
        ]);
        steps(&[
            (0, Exit, Reload),
            (60, Exit, Reload),
            (120, Exit, Reload),
            (180, Exit, None),
            (181, Hotkey, Reload),
            (182, Ready, None),
            (183, Hotkey, Toggle),
        ]);
    }
}
