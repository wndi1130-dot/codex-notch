//! When to ring the "띠링" chime: a session newly needs the user's answer (default),
//! and optionally when a session/worker hits quota or fails.

use crate::state::{Dispatch, DispatchState, Lead, LeadState, StopReason};
use std::collections::HashMap;

pub const QUIET_MS: i64 = 3_000;
const FORGET_MS: i64 = 3_600_000;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AlertPrefs {
    pub muted: bool,
    pub on_needs_input: bool,
    pub on_quota: bool,
    pub on_fail: bool,
}

impl Default for AlertPrefs {
    fn default() -> Self {
        Self { muted: false, on_needs_input: true, on_quota: false, on_fail: false }
    }
}

#[derive(Default)]
pub struct Alert {
    seen: HashMap<String, (LeadState, bool, i64)>,
    seen_disp: HashMap<String, (DispatchState, i64)>,
    primed: bool,
    last_ring: Option<i64>,
}

impl Alert {
    /// Legacy API: rings only when a session newly transitions to `NeedsInput`.
    pub fn observe(&mut self, leads: &[Lead], now: i64) -> bool {
        self.observe_all(leads, &[], &AlertPrefs::default(), now)
    }

    /// Evaluates leads and dispatches against user alert preferences.
    pub fn observe_all(&mut self, leads: &[Lead], dispatches: &[Dispatch], prefs: &AlertPrefs, now: i64) -> bool {
        let mut fresh = false;
        for l in leads {
            let is_quota = matches!(l.stop, Some(StopReason::Quota { .. }));
            let before = self.seen.insert(l.id.clone(), (l.state, is_quota, now));
            let prev_state = before.map(|(s, _, _)| s);
            let prev_quota = before.map(|(_, q, _)| q).unwrap_or(false);
            if prefs.on_needs_input && l.state == LeadState::NeedsInput && prev_state != Some(LeadState::NeedsInput) {
                fresh = true;
            }
            if prefs.on_quota && l.state == LeadState::Stopped && is_quota && !prev_quota {
                fresh = true;
            }
        }
        for d in dispatches {
            let prev = self.seen_disp.insert(d.id.clone(), (d.state, now)).map(|(s, _)| s);
            if prefs.on_quota && d.state == DispatchState::QuotaStopped && prev != Some(DispatchState::QuotaStopped) {
                fresh = true;
            }
            if prefs.on_fail
                && matches!(d.state, DispatchState::Failed | DispatchState::Lost)
                && !matches!(prev, Some(DispatchState::Failed | DispatchState::Lost))
            {
                fresh = true;
            }
        }
        self.seen.retain(|_, (_, _, at)| now - *at <= FORGET_MS);
        self.seen_disp.retain(|_, (_, at)| now - *at <= FORGET_MS);
        let primed = std::mem::replace(&mut self.primed, true);
        if prefs.muted || !fresh || !primed {
            return false;
        }
        if let Some(last) = self.last_ring {
            if now >= last && now - last < QUIET_MS {
                return false;
            }
        }
        self.last_ring = Some(now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::Vendor;

    fn lead(id: &str, state: LeadState) -> Lead {
        Lead { id: id.into(), vendor: Vendor::Claude, title: id.into(), model: None, cwd: None, started_at: 0, updated_at: 0, state, stop: None, activity: None, steps: vec![], account: None, busy_since: None }
    }
    use LeadState::{Idle, NeedsInput as Wait, Working};

    #[test]
    fn already_waiting_at_start_stays_quiet() {
        let mut a = Alert::default();
        assert!(!a.observe(&[lead("a", Wait)], 1_000));
        assert!(!a.observe(&[lead("a", Wait)], 2_000));
    }

    #[test]
    fn rings_once_when_a_session_starts_waiting() {
        let mut a = Alert::default();
        assert!(!a.observe(&[lead("a", Working)], 1_000));
        assert!(a.observe(&[lead("a", Wait)], 2_000));
        assert!(!a.observe(&[lead("a", Wait)], 9_000));
    }

    #[test]
    fn a_new_session_that_appears_waiting_rings() {
        let mut a = Alert::default();
        assert!(!a.observe(&[lead("a", Idle)], 1_000));
        assert!(a.observe(&[lead("a", Idle), lead("b", Wait)], 2_000));
    }

    #[test]
    fn several_at_once_make_one_ring() {
        let mut a = Alert::default();
        assert!(!a.observe(&[lead("a", Working), lead("b", Working)], 1_000));
        assert!(a.observe(&[lead("a", Wait), lead("b", Working)], 2_000));
        assert!(!a.observe(&[lead("a", Wait), lead("b", Wait)], 3_500));
    }

    #[test]
    fn a_new_question_after_answering_rings_again() {
        let mut a = Alert::default();
        assert!(!a.observe(&[lead("a", Working)], 1_000));
        assert!(a.observe(&[lead("a", Wait)], 2_000));
        assert!(!a.observe(&[lead("a", Working)], 10_000));
        assert!(a.observe(&[lead("a", Wait)], 20_000));
    }

    #[test]
    fn a_session_missing_for_a_moment_does_not_ring_twice() {
        let mut a = Alert::default();
        assert!(!a.observe(&[lead("a", Working)], 1_000));
        assert!(a.observe(&[lead("a", Wait)], 2_000));
        assert!(!a.observe(&[], 10_000));
        assert!(!a.observe(&[lead("a", Wait)], 20_000));
    }

    #[test]
    fn clock_going_back_does_not_mute() {
        let mut a = Alert::default();
        assert!(!a.observe(&[lead("a", Working)], 100_000));
        assert!(a.observe(&[lead("a", Wait)], 100_500));
        assert!(!a.observe(&[lead("a", Working)], 50_000));
        assert!(a.observe(&[lead("a", Wait)], 50_500));
    }

    #[test]
    fn stopped_or_idle_never_rings_by_default_and_mute_silences_all() {
        let mut a = Alert::default();
        assert!(!a.observe(&[lead("a", Working)], 1_000));
        assert!(!a.observe(&[lead("a", LeadState::Stopped)], 2_000));
        assert!(!a.observe(&[lead("a", Idle)], 9_000));

        let muted = AlertPrefs { muted: true, ..AlertPrefs::default() };
        assert!(!a.observe_all(&[lead("a", Wait)], &[], &muted, 20_000));
    }

    #[test]
    fn quota_alert_rings_when_enabled() {
        let mut a = Alert::default();
        let prefs = AlertPrefs { muted: false, on_needs_input: false, on_quota: true, on_fail: false };
        let mut l = lead("a", Working);
        assert!(!a.observe_all(&[l.clone()], &[], &prefs, 1_000));
        l.state = LeadState::Stopped;
        l.stop = Some(StopReason::Quota { resets_at: None, detail: None });
        assert!(a.observe_all(&[l.clone()], &[], &prefs, 5_000));
        assert!(!a.observe_all(&[l], &[], &prefs, 10_000));
    }
}
