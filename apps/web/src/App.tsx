import { useEffect, useState } from "react";
import type { Correction, LedgerEntry, Library, Rulebook } from "@tidy/shared";
import { api, session } from "./api";

type Tab = "libraries" | "rulebook" | "activity" | "review";

const TABS: { id: Tab; num: string; label: string }[] = [
  { id: "libraries", num: "01", label: "Libraries" },
  { id: "rulebook", num: "02", label: "Rulebook" },
  { id: "activity", num: "03", label: "Activity" },
  { id: "review", num: "04", label: "Review" },
];

const STATIONS = [
  "01 Library", "02 Change feed", "03 Idempotency gate", "04 Fetch + extract",
  "05 Schema registry", "06 Classify + name", "07 Confidence gate", "08 Review queue",
  "09 Apply to graph", "→ Loop closed",
];

type GraphState = "ok" | "invalid" | "unset" | "down";

export function App() {
  const [tab, setTab] = useState<Tab>("libraries");
  const [graph, setGraph] = useState<GraphState>("down");
  const [localFolders, setLocalFolders] = useState(0);
  const [signedIn, setSignedIn] = useState(() => session.token() !== null);

  useEffect(() => {
    const out = () => setSignedIn(false);
    window.addEventListener("tidy:signed-out", out);
    return () => window.removeEventListener("tidy:signed-out", out);
  }, []);

  useEffect(() => {
    const check = () =>
      api.health().then((h) => { setGraph(h.graph); setLocalFolders(h.localFolders); }).catch(() => setGraph("down"));
    check();
    const t = setInterval(check, 30_000);
    return () => clearInterval(t);
  }, []);

  // "connected" is earned: the API verified the credentials with a real
  // token round-trip before reporting ok.
  const sysClass = graph === "ok" ? "on" : graph === "down" ? "unknown" : "";
  const sysText = {
    ok: "Graph: connected",
    invalid: "Graph: credentials rejected",
    unset: localFolders > 0 ? "Graph: off - watching local folders" : "Graph: offline - UI-only",
    down: "API unreachable",
  }[graph];

  return (
    <div className="app">
      <header className="top">
        <h1 className="wordmark">
          Tidy
          <small>Automatic filename enforcement · SharePoint</small>
        </h1>
        <span className={`sysline ${sysClass}`} role="status">
          <span className="dot" aria-hidden="true" /> {sysText}
        </span>
        {signedIn && <button className="act secondary" onClick={session.signOut}>Sign out</button>}
      </header>

      <div className="strip" aria-label="What this machine does">
        <div className="in">Halvenor PR draft FINAL v2 (3).docx</div>
        <div className="arrow">→ ENFORCED →</div>
        <div className="out">
          <span>2026-01-14_<b>Halvenor</b>_PressRelease_Phase2-Topline_v2.docx</span>
        </div>
      </div>

      <details className="siteplan">
        <summary>New here? What everything means</summary>
        <dl>
          <div>
            <dt>What this does</dt>
            <dd>
              When someone saves a file into a watched SharePoint folder, Tidy reads what is
              inside the file and renames it to the agreed format. The messy name goes in, the clean
              name comes out. Nobody has to remember the naming rules.
            </dd>
          </div>
          <div>
            <dt>01 Libraries</dt>
            <dd>
              The SharePoint folders being watched. Every new library starts in <b>dry-run</b>:
              Tidy only <i>suggests</i> names and changes nothing until you press "Go live". The
              library ID is a technical code; whoever set this up can give it to you.
            </dd>
          </div>
          <div>
            <dt>02 Rulebook</dt>
            <dd>
              The naming rules for each library: what a finished filename looks like and which
              document types are allowed. Editing it is technical for now, so change it together
              with whoever runs this system.
            </dd>
          </div>
          <div>
            <dt>03 Activity</dt>
            <dd>
              The paper trail. Every file Tidy has touched, with its old name, its new name,
              and how confident Tidy was.
            </dd>
          </div>
          <div>
            <dt>04 Review</dt>
            <dd>
              Files Tidy was not sure about. It shows you its best suggestion; you approve
              it, fix the name first, or dismiss it. When this queue is empty, everything is being
              handled automatically.
            </dd>
          </div>
          <div>
            <dt>The promise</dt>
            <dd>
              The original filename is always saved with the file, and any rename can be reversed
              with Undo in the Activity tab, unless the file was edited or renamed since. Nothing is ever renamed on
              a guess: Tidy is either confident or it asks you.
            </dd>
          </div>
        </dl>
      </details>

      <nav className="tabs" aria-label="Sections">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>
            <span className="num">{t.num}</span>
            {t.label}
          </button>
        ))}
      </nav>

      <div className="panel">
        {!signedIn && <SignInView onSignedIn={() => setSignedIn(true)} />}
        {signedIn && tab === "libraries" && <LibrariesView />}
        {signedIn && tab === "rulebook" && <RulebookView />}
        {signedIn && tab === "activity" && <LedgerView mode="activity" />}
        {signedIn && tab === "review" && <LedgerView mode="review" />}
      </div>

      <div className="ticker" aria-hidden="true">
        {STATIONS.map((s, i) => (
          <span key={i}>{s}<span className="sep">///</span></span>
        ))}
      </div>
    </div>
  );
}

/** Confidence as a block-character meter: ▓▓▓▓▓▓▓░░░ 0.72 */
function Meter({ value }: { value: number | null }) {
  if (value === null) return <span className="mono">-</span>;
  const filled = Math.round(value * 10);
  const cls = value >= 0.85 ? "hi" : value >= 0.6 ? "mid" : "lo";
  return (
    <span className={`meter ${cls}`} title={`confidence ${value.toFixed(2)}`}>
      <span className="blocks">{"▓".repeat(filled)}{"░".repeat(10 - filled)}</span> {value.toFixed(2)}
    </span>
  );
}

// ---------- Sign in ----------

function SignInView({ onSignedIn }: { onSignedIn: () => void }) {
  const [token, setToken] = useState("");
  const [err, setErr] = useState("");

  const signIn = async () => {
    setErr("");
    session.signIn(token.trim());
    try {
      await api.libraries();
      onSignedIn();
    } catch (e) {
      session.signOut();
      setErr(String(e));
    }
  };

  return (
    <div>
      <div className="label">Sign in</div>
      <p className="muted" style={{ marginBottom: 12 }}>
        Paste your admin token. Whoever runs Tidy sets it in ADMIN_TOKENS, and your name is recorded on what you approve, dismiss or undo.
      </p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); void signIn(); }}>
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Admin token" aria-label="Admin token" autoComplete="off" />
        <button className="act" type="submit" disabled={!token.trim()}>Sign in</button>
      </form>
      {err && <p className="error" style={{ marginTop: 12 }}>{err}</p>}
    </div>
  );
}

// ---------- 01 Libraries ----------

function LibrariesView() {
  const [libs, setLibs] = useState<Library[]>([]);
  const [driveId, setDriveId] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const reload = () => api.libraries().then(setLibs).catch((e) => setErr(String(e)));
  useEffect(() => { reload(); }, []);

  const onboard = async () => {
    setErr(""); setMsg("");
    try {
      const res = await api.onboardLibrary(driveId.trim());
      setMsg(
        res.columnsCreated.length
          ? `Onboarded "${res.library.displayName}" - provisioned columns: ${res.columnsCreated.join(", ")}`
          : `Onboarded "${res.library.displayName}" - columns already present`,
      );
      setDriveId("");
      reload();
    } catch (e) { setErr(String(e)); }
  };

  const toggleDryRun = async (lib: Library) => {
    try {
      await api.setDryRun(lib.id, !lib.dryRun);
      reload();
    } catch (e) { setErr(String(e)); }
  };

  return (
    <>
      <div className="label">Onboard a library</div>
      <div className="row" style={{ marginBottom: 24 }}>
        <input
          placeholder="GRAPH DRIVE ID - provisions metadata columns, starts in dry-run"
          value={driveId}
          onChange={(e) => setDriveId(e.target.value)}
          aria-label="Graph drive id of a library to onboard"
        />
        <button className="act" onClick={onboard} disabled={!driveId.trim()}>Onboard</button>
      </div>
      {msg && <p className="muted" style={{ marginBottom: 16 }}>{msg}</p>}
      {err && <p className="error" style={{ marginBottom: 16 }}>{err}</p>}

      {libs.length === 0 ? (
        <div className="empty">
          <h3>Nothing<br />watched.</h3>
          <p>Paste a drive id above. Tidy starts in dry-run - it proposes, you approve.</p>
        </div>
      ) : (
        <table>
          <thead><tr><th>Library</th><th>Source</th><th>Mode</th><th /></tr></thead>
          <tbody>
            {libs.map((l) => (
              <tr key={l.id}>
                <td style={{ fontWeight: 700 }}>{l.displayName}</td>
                <td className="mono">{l.source === "local" ? "local folder" : l.id}</td>
                <td>
                  <span className={`stamp ${l.dryRun ? "needs_review" : "applied"}`}>
                    {l.dryRun ? "dry-run" : "live"}
                  </span>
                </td>
                <td style={{ textAlign: "right" }}>
                  <button className="act secondary" onClick={() => toggleDryRun(l)}>
                    {l.dryRun ? "Go live" : "Back to dry-run"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

// ---------- 02 Rulebook ----------

const RULEBOOK_EXAMPLE: Rulebook = {
  template: "{date}_{client}_{doctype}_{descriptor}_v{version}",
  client: "Halvenor",
  dateFormat: "YYYY-MM-DD",
  allowedDocTypes: ["PressRelease", "MediaAlert", "FactSheet"],
  descriptorVocabulary: [],
  // Live mode needs a marker for every doc type and a keyword for every descriptor.
  docTypeMarkers: { PressRelease: ["FOR IMMEDIATE RELEASE"], MediaAlert: ["MEDIA ALERT"], FactSheet: ["FACT SHEET"] },
  descriptorKeywords: {},
  confidenceThreshold: 0.7,
};

function RulebookView() {
  const [libs, setLibs] = useState<Library[]>([]);
  const [libraryId, setLibraryId] = useState("");
  const [text, setText] = useState("");
  const [corrections, setCorrections] = useState<Correction[]>([]);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  useEffect(() => { api.libraries().then(setLibs).catch(() => {}); }, []);

  useEffect(() => {
    if (!libraryId) return;
    setMsg(""); setErr("");
    api.rulebook(libraryId)
      .then((rb) => setText(JSON.stringify(rb, null, 2)))
      .catch(() => setText(JSON.stringify(RULEBOOK_EXAMPLE, null, 2)));
    api.corrections(libraryId).then(setCorrections).catch(() => setCorrections([]));
  }, [libraryId]);

  const save = async () => {
    setMsg(""); setErr("");
    try {
      const rb = JSON.parse(text) as Rulebook;
      await api.saveRulebook(libraryId, rb);
      setMsg("Saved.");
    } catch (e) { setErr(String(e)); }
  };

  return (
    <>
      <div className="label">The law of the library</div>
      <div className="row" style={{ marginBottom: 16 }}>
        <select value={libraryId} onChange={(e) => setLibraryId(e.target.value)} aria-label="Library">
          <option value="">- pick a library -</option>
          {libs.map((l) => <option key={l.id} value={l.id}>{l.displayName}</option>)}
        </select>
        <button className="act" onClick={save} disabled={!libraryId}>Save rulebook</button>
      </div>
      {libraryId ? (
        <textarea className="mono" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} aria-label="Rulebook JSON" />
      ) : (
        <div className="empty">
          <h3>No rules,<br />no renames.</h3>
          <p>Pick a library. Its convention is config, not code - a structured editor replaces this JSON later.</p>
        </div>
      )}
      {msg && <p className="muted" style={{ marginTop: 12 }}>{msg}</p>}
      {err && <p className="error" style={{ marginTop: 12 }}>{err}</p>}

      {libraryId && corrections.length > 0 && (
        <div style={{ marginTop: 32 }}>
          <div className="label">Corrections from fix-and-approve - fed back to the classifier</div>
          <p className="muted" style={{ marginBottom: 12 }}>
            A pattern here usually means a descriptor belongs in the vocabulary above.
          </p>
          <table>
            <thead><tr><th>Model proposed</th><th>Corrected to</th><th>When</th></tr></thead>
            <tbody>
              {corrections.map((c) => (
                <tr key={c.id}>
                  <td className="mono">{c.proposedName}</td>
                  <td className="mono" style={{ fontWeight: 700 }}>{c.correctedName}</td>
                  <td className="muted">{c.createdAt}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

// ---------- 03 Activity + 04 Review ----------

function LedgerView({ mode }: { mode: "activity" | "review" }) {
  const [entries, setEntries] = useState<LedgerEntry[]>([]);
  const [err, setErr] = useState("");

  const reload = () =>
    (mode === "activity" ? api.activity() : api.review()).then(setEntries).catch((e) => setErr(String(e)));
  useEffect(() => { reload(); }, [mode]);

  const approve = async (e: LedgerEntry) => {
    const name = window.prompt("Approve with this name (edit to fix-and-approve):", e.proposedName ?? "");
    if (name === null) return;
    try { await api.approve(e.id, name); reload(); } catch (x) { setErr(String(x)); }
  };
  const retry = async (e: LedgerEntry) => {
    try { await api.retry(e.id); reload(); } catch (x) { setErr(String(x)); reload(); }
  };
  const dismiss = async (e: LedgerEntry) => {
    try { await api.dismiss(e.id); reload(); } catch (x) { setErr(String(x)); }
  };
  const undo = async (e: LedgerEntry) => {
    if (!window.confirm(`Rename "${e.finalName}" back to "${e.originalName}"?`)) return;
    // Reload on failure too: a failed column clear still restores the name.
    try { await api.undo(e.id); reload(); } catch (x) { setErr(String(x)); reload(); }
  };
  const canUndo = (e: LedgerEntry) => e.status === "applied" && e.originalName !== null && e.finalName !== e.originalName;

  return (
    <>
      <div className="label">{mode === "activity" ? "The ledger - everything Tidy touched" : "Awaiting a human stamp"}</div>
      {err && <p className="error" style={{ marginBottom: 12 }}>{err}</p>}
      {entries.length === 0 ? (
        <div className="empty">
          {mode === "review" ? (
            <>
              <h3>Queue<br />empty.</h3>
              <p>Nothing needs a human. That's the system working.</p>
            </>
          ) : (
            <>
              <h3>No files<br />processed.</h3>
              <p>Drop a file in a watched library. The ledger records every move - original name preserved, always.</p>
            </>
          )}
        </div>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Original</th><th>Proposed / final</th><th>Confidence</th><th>Status</th><th>Note</th><th>By</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td className="mono">{e.originalName}</td>
                <td className="mono" style={{ fontWeight: 700 }}>{e.finalName ?? e.proposedName ?? "-"}</td>
                <td><Meter value={e.confidence} /></td>
                <td><span className={`stamp ${e.status}`}>{e.status.replace("_", " ")}</span></td>
                <td className="muted">{e.error ?? ""}</td>
                <td className="muted">{e.actor ?? ""}</td>
                <td>
                  {mode === "review" && (
                    <div className="row">
                      <button className="act" onClick={() => approve(e)}>Approve</button>
                      {(e.status === "failed" || e.error?.startsWith("interrupted:")) && (
                        <button className="act secondary" onClick={() => retry(e)}>Retry</button>
                      )}
                      <button className="act secondary" onClick={() => dismiss(e)}>Dismiss</button>
                    </div>
                  )}
                  {mode === "activity" && canUndo(e) && (
                    <button className="act secondary" onClick={() => undo(e)}>Undo</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
