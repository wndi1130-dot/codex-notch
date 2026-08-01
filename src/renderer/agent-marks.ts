// Agent marks for the hub and the notch bar.
//
// Both marks take their colour from `currentColor` so the caller can tint them
// with the agent's status. The Codex glyph ships as a single-colour PNG, so it
// is applied as a mask rather than an <img>; the Anthropic sunburst is drawn
// here because it has to scale down to a 14px pod without turning to mush.

type AgentMarkVendor = "codex" | "claude";

const createAgentMark = ((): ((vendor: AgentMarkVendor, size: number) => HTMLElement) => {
  const SVG_NS = "http://www.w3.org/2000/svg";

  // 11 tapered rays, drawn as petals so they stay legible when the mark shrinks.
  const RAY_COUNT = 11;
  const INNER_RADIUS = 4.8;
  const OUTER_RADIUS = 23;
  const HALF_WIDTH = 4.3;
  const CORE_RADIUS = 5.4;

  function sunburstPaths(): string[] {
    const paths: string[] = [];
    for (let index = 0; index < RAY_COUNT; index += 1) {
      const angle = (index / RAY_COUNT) * Math.PI * 2 - Math.PI / 2;
      const ux = Math.cos(angle);
      const uy = Math.sin(angle);
      const nx = -uy;
      const ny = ux;
      const mid = INNER_RADIUS + 0.58 * (OUTER_RADIUS - INNER_RADIUS);
      const at = (radius: number, offset: number): string =>
        `${(32 + ux * radius + nx * offset).toFixed(2)} ${(32 + uy * radius + ny * offset).toFixed(2)}`;
      paths.push(
        `M ${at(INNER_RADIUS, 1.15)} Q ${at(mid, HALF_WIDTH)} ${at(OUTER_RADIUS, 0)}` +
          ` Q ${at(mid, -HALF_WIDTH)} ${at(INNER_RADIUS, -1.15)} Z`,
      );
    }
    return paths;
  }

  function claudeMark(size: number): HTMLElement {
    const host = document.createElement("span");
    host.className = "agent-mark agent-mark-claude";
    host.style.setProperty("--mark-size", `${size}px`);

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 64 64");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("fill", "currentColor");
    for (const definition of sunburstPaths()) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", definition);
      svg.append(path);
    }
    const core = document.createElementNS(SVG_NS, "circle");
    core.setAttribute("class", "agent-mark-core");
    core.setAttribute("cx", "32");
    core.setAttribute("cy", "32");
    core.setAttribute("r", String(CORE_RADIUS));
    svg.append(core);

    host.append(svg);
    return host;
  }

  function codexMark(size: number): HTMLElement {
    const host = document.createElement("span");
    host.className = "agent-mark agent-mark-codex";
    host.style.setProperty("--mark-size", `${size}px`);
    return host;
  }

  return (vendor: AgentMarkVendor, size: number): HTMLElement =>
    vendor === "claude" ? claudeMark(size) : codexMark(size);
})();
