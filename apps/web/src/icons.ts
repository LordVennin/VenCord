// Small line icons drawn in the current text colour, so they follow the
// theme and hover state. Two meanings:
//   hiddenScreenIcon — a stream that is hidden (a monitor with an X);
//   eyeSlashIcon     — hidden or blurred content (spoilers, hidden cards).

const SVG_NS = "http://www.w3.org/2000/svg";

function lineIcon(className: string, parts: Array<[string, Record<string, string>]>, size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("line-icon", className);

  for (const [tag, attributes] of parts) {
    const shape = document.createElementNS(SVG_NS, tag);

    for (const [name, value] of Object.entries(attributes)) {
      shape.setAttribute(name, value);
    }

    svg.append(shape);
  }

  return svg;
}

export function hiddenScreenIcon(size = 16): SVGSVGElement {
  return lineIcon(
    "hidden-screen-icon",
    [
      ["rect", { x: "2.5", y: "3.5", width: "19", height: "13", rx: "2" }], // screen
      ["path", { d: "M8 20.5h8M12 16.5v4" }], // stand
      ["path", { d: "M9 7.5l6 5M15 7.5l-6 5" }], // the X
    ],
    size
  );
}

export function eyeSlashIcon(size = 16): SVGSVGElement {
  return lineIcon(
    "eye-slash-icon",
    [
      ["path", { d: "M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" }], // eye
      ["circle", { cx: "12", cy: "12", r: "2.75" }], // pupil
      ["path", { d: "M4 20L20 4" }], // the slash
    ],
    size
  );
}
