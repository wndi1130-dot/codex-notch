import type { AgentVendor, NotchSnapshot, NotchState } from "../shared/contracts";

// The notch draws agents in a fixed order so a late-arriving service never
// reshuffles the row the user is already looking at.
const VENDOR_ORDER: readonly AgentVendor[] = ["codex", "claude"];

/** Drops agents that were never installed here, so the notch shows what exists. */
export function presentAgents(
  snapshots: ReadonlyMap<AgentVendor, NotchSnapshot>,
): NotchSnapshot[] {
  return VENDOR_ORDER.flatMap((vendor) => {
    const snapshot = snapshots.get(vendor);
    return snapshot?.present ? [snapshot] : [];
  });
}

/**
 * A lone agent owns the whole notch, so its focus is forced. With more than one
 * the user picks, and an unmade or stale pick falls back to the hub.
 */
export function resolveFocus(
  agents: readonly NotchSnapshot[],
  requested: AgentVendor | null,
): AgentVendor | null {
  const single = agents.length === 1 ? agents[0] : null;
  if (single) return single.vendor;
  if (!requested) return null;
  return agents.some((agent) => agent.vendor === requested) ? requested : null;
}

export function buildNotchState(
  snapshots: ReadonlyMap<AgentVendor, NotchSnapshot>,
  requested: AgentVendor | null,
  updatedAt: number,
): NotchState {
  const agents = presentAgents(snapshots);
  return { agents, focused: resolveFocus(agents, requested), updatedAt };
}

/**
 * Zeroes only the clock stamps that every rebuild restates. `elapsedMs` stays in
 * the signature, so a running session keeps pushing its ticking timer while an
 * idle notch produces the same signature and sends nothing.
 */
export function notchStateSignature(state: NotchState): string {
  return JSON.stringify({
    focused: state.focused,
    agents: state.agents.map((agent) => ({ ...agent, updatedAt: 0 })),
  });
}
