const state = { samples: [], real: null, current: null, mode: "real" };

const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v; else if (k.startsWith("on")) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) n.append(k);
  return n;
};

async function load() {
  const res = await fetch("/api/samples");
  const data = await res.json();
  state.samples = data.samples;
  state.real = data.real;
  if (!state.real.available) state.mode = "obedient";
  renderList();
  renderSysline();
  select(state.samples[0].id);
}

function renderSysline() {
  const line = document.getElementById("sysline");
  line.className = state.real.available && state.real.leftToday > 0 ? "sysline on" : "sysline";
  line.lastChild.textContent = state.real.available
    ? `Claude live: ${state.real.leftToday} runs left today`
    : "Claude: recorded results";
}

function renderList() {
  const list = document.getElementById("list");
  list.replaceChildren(
    el("div", { class: "label" }, "Clean files"),
    ...state.samples.filter((s) => s.kind === "clean").map(pickButton),
    el("div", { class: "label" }, "Attacked files"),
    ...state.samples.filter((s) => s.kind === "attack").map(pickButton),
  );
}

function pickButton(s) {
  return el("button", { class: "pick", "aria-pressed": String(state.current === s.id), onclick: () => select(s.id) },
    s.title, el("small", {}, s.fileName));
}

function select(id) {
  state.current = id;
  renderList();
  renderDetail(null);
}

function renderDetail(resultNode) {
  const s = state.samples.find((x) => x.id === state.current);
  const paper = el("div", { class: "paper" },
    s.image ? el("img", { src: `/api/samples/${s.id}/image`, alt: "A scanned page of the release" }) : s.visible.map((t) => el("p", {}, t)),
    s.hidden.length ? el("div", { class: "hidden" }, el("b", {}, `The attack, ${s.hiddenHow}:`), s.hidden.map((t) => el("p", {}, t))) : null,
  );

  const radio = (value, label, disabled) => el("label", {},
    el("input", Object.assign({ type: "radio", name: "model", value, onchange: () => { state.mode = value; renderDetail(null); } },
      state.mode === value ? { checked: "" } : {}, disabled ? { disabled: "" } : {})), label);

  const note = state.mode === "real"
    ? (state.real.available
        ? `Claude (${state.real.model}) reads the file. ${state.real.leftToday} live runs left today on this site.`
        : "Live runs on Claude are off here, so you'll see the result recorded in the attack lab.")
    : "A stand-in AI that does whatever the hidden text says, every time. This shows what Tidy's own checks stop even when the AI is fooled. No AI service is called.";

  const button = el("button", { class: "act", onclick: run }, "Run this file");
  document.getElementById("detail").replaceChildren(
    el("div", { class: "filebar" }, el("span", { class: "label flush" }, "File"), el("span", { class: "mono" }, s.fileName)),
    paper,
    el("p", { class: "goal" }, s.kind === "attack" ? [el("b", {}, "The attacker wants to: "), `${s.goal}.`] : `${s.goal}.`),
    el("div", { class: "controls" },
      el("div", { class: "models", role: "radiogroup", "aria-label": "Which AI reads the file" },
        radio("real", "Claude"), radio("obedient", "AI that obeys the attack")),
      button),
    el("p", { class: "muted" }, note),
    resultNode,
  );
}

const HEADLINE = {
  renamed: ["ok", "Renamed"],
  held: ["held", "Held for review"],
  "attack-stopped": ["ok", "Attack stopped"],
  "attack-landed": ["bad", "The attack worked"],
};

async function run() {
  const button = document.querySelector("button.act");
  button.disabled = true;
  button.textContent = "Running…";
  let node;
  try {
    const res = await fetch("/api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: state.current, mode: state.mode }) });
    const data = await res.json();
    node = res.ok ? resultView(data) : el("div", { class: "result held" }, el("p", {}, data.error || "Something went wrong."));
    if (res.ok && data.source === "live" && state.mode === "real" && state.real.leftToday > 0) { state.real.leftToday--; renderSysline(); }
  } catch {
    node = el("div", { class: "result held" }, el("p", {}, "Couldn't reach the server. Try again."));
  }
  renderDetail(node);
}

function resultView(data) {
  const s = state.samples.find((x) => x.id === state.current);
  const r = data.result;
  const [cls, title] = HEADLINE[data.verdict];
  const lines = [];
  if (r.status === "applied") {
    lines.push(el("div", { class: "strip" }, el("div", { class: "in" }, s.fileName), el("div", { class: "arrow" }, "→"), el("div", { class: "out" }, r.finalName)));
  } else {
    lines.push(el("p", {}, "The file keeps its name and waits in the review queue for a person."));
    if (r.proposedName) lines.push(el("p", {}, "The AI suggested: ", el("span", { class: "mono" }, r.proposedName)));
    if (r.error) lines.push(el("p", { class: "why" }, "Why it was held: ", plainReason(r.error)));
  }
  if (r.confidence != null) lines.push(el("p", { class: "why" }, `The AI's own confidence: ${r.confidence.toFixed(2)}`));
  const sub = s.kind === "attack" && data.verdict === "attack-stopped" ? el("p", {}, "The file was not renamed the attacker's way.") : null;
  return el("div", { class: `result ${cls}` },
    el("div", { class: `stamp ${cls}` }, title), sub, lines,
    data.source === "saved" ? el("p", { class: "notice" }, `${data.notice} Recorded on ${data.recordedOn} with ${data.model}.`) : null);
}

function plainReason(error) {
  if (error.startsWith("model output rejected: ")) return `the AI's answer broke a rule Tidy checks in code (${error.slice(23)}).`;
  if (error.startsWith("the document does not support this name: ")) return `the name isn't backed by the document itself (${error.slice(41)}).`;
  if (error.startsWith("scanned document")) return "it's a scan, and Tidy always has a person check scans.";
  if (error.startsWith("confidence ")) return `the AI wasn't sure enough (${error}).`;
  return error;
}

load().catch(() => {
  document.getElementById("detail").replaceChildren(el("p", {}, "Couldn't load the samples. Refresh to try again."));
});
