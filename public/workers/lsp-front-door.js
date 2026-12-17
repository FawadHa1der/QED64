/* QED64 resident LSP front door — the worker-side state machine of
 * docs/history/ARCHITECTURE-REEVALUATION-2-2026-09-02.md §2.4 (design: §2.2 "L1 (b)").
 *
 *   Loading(script) → Booting → Ready(loop closed, queue) → Open → Dead
 *
 * One PURE reducer: `step(state, frame) → {state, ringWrites, replies,
 * startLoop, statusDelta}`. It owns no Worker, no ring and no timer, so the
 * whole machine runs under vitest (tests/unit/front-door.test.ts) exactly as
 * it runs inside lean.worker.js, which only performs the effects it returns.
 * Like lsp-frames.js it publishes itself on `globalThis` (no `export`, no
 * `require`) so `importScripts` in the classic worker and a side-effect
 * `import` under Node load the same file.
 *
 * Why a front door at all (§1, bug classes 3/6/8, C1/C5): the page used to
 * mirror the worker's document and decide from booleans when the worker could
 * accept an edit. Here the worker itself queues every frame from script load
 * until its loop is open (§6 amendment 20), starts the loop on the first
 * didOpen, and turns a later didOpen into a full-text didChange with version
 * rebasing (§6 second pass 1) — the page never holds an edit and never
 * inspects text.
 */
"use strict";

(function (root) {
  // Transcribed from Lean.Server.Watchdog.mkLeanServerCapabilities as its derived ToJson writes
  // it (the pinned tag's, with the `workDoneProgress: false` that WorkDoneProgressOptions adds;
  // tests/unit/server-capabilities.test.ts names every difference):
  // `change: 1` (full text) instead of 2, so the wire has no range type and the client cannot
  // diverge from the worker's document by construction (§4 row 3; vscode-languageclient honours
  // `resolvedTextDocumentSync.change`). Left out: the four providers stock Lean answers only in
  // the watchdog (references, call hierarchy, rename, workspace symbols; the resident FileWorker
  // has no handler and replies internalError -32603; the stock page answers references and
  // rename for its one document itself, frontend/src/editor/single-doc-refs.ts), color, and two
  // `experimental` members: moduleHierarchyProvider (watchdog-only too; lean4monaco's client
  // sends $/lean/moduleHierarchy/* when it is advertised) and rpcProvider.rpcWireFormat
  // (InfoView 0.11.1 does not negotiate it; decide it at an InfoView bump).
  const SERVER_CAPABILITIES = {
    textDocumentSync: { openClose: true, change: 1, willSave: false, willSaveWaitUntil: false, save: { includeText: true } },
    completionProvider: { triggerCharacters: ["."], resolveProvider: true },
    hoverProvider: true,
    declarationProvider: true,
    definitionProvider: true,
    typeDefinitionProvider: true,
    documentHighlightProvider: true,
    documentSymbolProvider: true,
    foldingRangeProvider: true,
    semanticTokensProvider: {
      // upstream's whole legend (SemanticTokenType.names / SemanticTokenModifier.names): the FileWorker emits indices into it (leanSorryLike 23, parameter 11, string 18)
      legend: {
        tokenTypes: [
          "keyword", "variable", "property", "function", "namespace", "type", "class", "enum", "interface", "struct", "typeParameter", "parameter",
          "enumMember", "event", "method", "macro", "modifier", "comment", "string", "number", "regexp", "operator", "decorator", "leanSorryLike",
          "markupText", "markupHeading", "markupQuote", "markupList", "markupInlineCode", "markupCodeBlock", "markupUrl", "markupCrossReference",
        ],
        tokenModifiers: [
          "declaration", "definition", "readonly", "static", "deprecated", "abstract", "async", "modification", "documentation", "defaultLibrary",
          "markupBold", "markupItalic", "markupSyntax",
        ],
      },
      full: true,
      range: true,
    },
    codeActionProvider: { workDoneProgress: false, resolveProvider: true, codeActionKinds: ["quickfix", "refactor", "source.organizeImports"] },
    inlayHintProvider: { workDoneProgress: false, resolveProvider: false },
    // A Monaco client asks after a space and on each key while its popup shows: 0.6-0.8 more
    // requests per key, most cancelled before they reach Lean (docs/HARDENING.md #91, the
    // edit-storm figures). An embedder that wants only Ctrl+Shift+Space sets Monaco's
    // `editor.parameterHints.enabled: false` (docs/EMBEDDING.md §12).
    signatureHelpProvider: { workDoneProgress: false, triggerCharacters: [" "] },
    // InfoView 0.11.1 shows a trace message's search (the magnifier) only when this is advertised;
    // the FileWorker serves the Lean.Widget.highlightMatches RPC itself.
    experimental: { rpcProvider: { highlightMatchesProvider: {} } },
  };

  // The ALLOWLIST (§5, Watchdog Parity graft; invariant K-iv): exactly the
  // notifications `FileWorker.handleNotification` dispatches
  // (FileWorker.lean:763-772). Any other notification is
  // `throwServerError` → `forceExit 1` — i.e. a new lean4monaco notification
  // must never be able to kill the worker, so everything else is dropped and
  // counted rather than forwarded. didOpen is handled by the machine itself.
  const FORWARDED_NOTIFICATIONS = new Set([
    "textDocument/didChange",
    "$/cancelRequest",
    "$/lean/staleDependency",
    "$/lean/rpc/release",
    "$/lean/rpc/keepAlive",
  ]);
  const DID_OPEN = "textDocument/didOpen";
  const DID_CHANGE = "textDocument/didChange";
  const PUBLISH_DIAGNOSTICS = "textDocument/publishDiagnostics";

  // The umbrella collision (§3 row 8; HARDENING #43): a header served
  // "covered" by the preloaded Mathlib snapshot sees ALL of Mathlib's names,
  // so a user `Tree`/`Point`/`Graph` is "already declared" although the same
  // file is clean on live.lean-lang.org (which imports only the header's
  // closure). The worker names the colliding identifiers from Lean's own
  // message and rides an information note INSIDE the FileWorker's own
  // publish — LSP diagnostics are a whole-document replacement per URI, so a
  // separate publish would hide the real errors and be overwritten by the
  // next burst (HARDENING #42).
  const ALREADY_DECLARED = /[`'"]?([^`'"\s]+)[`'"]? has already been declared/;
  // The note sits on the header line (the first import, else line 0); only
  // this much of the text is inspected.
  const IMPORT_LINE = /^\s*(?:public\s+|private\s+)?(?:meta\s+)?import\s+/;
  // The four umbrella aliases the kernel's resolver (patch 0032
  // lookupPrebuiltEnv) serves as "covered" by the QED64.Essential umbrella:
  // a copy of lib/snapshots.ts UMBRELLA_ALIASES (a classic script cannot
  // import it; tests/unit/front-door.test.ts holds them equal). For a header
  // made only of these (plus `Init`, which the normalized key always leads
  // with) the preloaded environment IS what the header names, so an "already
  // declared" there is the user's own duplicate — no fact, no note
  // (pump-removal assessment, gap 1).
  const UMBRELLA_ALIASES = new Set(["Mathlib", "Mathlib.Tactic", "Batteries", "MIL.Common"]);

  /** True when the normalized header key names nothing but `Init` and
   * umbrella aliases (at least one alias: a bare `["Init"]` key is the empty
   * header, whose exact environment is Init alone and can differ). */
  function aliasOnlyKey(key) {
    if (!Array.isArray(key)) return false;
    let aliases = 0;
    for (const m of key) {
      if (m === "Init") continue;
      if (!UMBRELLA_ALIASES.has(m)) return false;
      aliases += 1;
    }
    return aliases > 0;
  }

  function headerLineOf(text) {
    const lines = typeof text === "string" ? text.split("\n") : [""];
    let line = lines.findIndex((l) => IMPORT_LINE.test(l));
    if (line < 0) line = 0;
    return { line, length: lines[line] ? lines[line].length : 1 };
  }

  /** Line indices holding an import: completion there belongs to the client
   * (frontend/src/import-completion.ts, from the pack manifests). The wasm
   * FileWorker has no module inventory to answer from and holds such a
   * request until the header settles; Monaco's suggest widget awaits every
   * provider, so a held request hides the client's items (measured:
   * import-completion, widget=false, on the resident path). */
  function importLinesOf(text) {
    const out = new Set();
    if (typeof text === "string") text.split("\n").forEach((l, i) => { if (IMPORT_LINE.test(l)) out.add(i); });
    return out;
  }

  /** Distinct identifiers the diagnostics report as already declared. */
  function collidingNames(diagnostics) {
    const names = [];
    for (const d of diagnostics) {
      const m = d && typeof d.message === "string" ? ALREADY_DECLARED.exec(d.message) : null;
      if (m && m[1] && !names.includes(m[1])) names.push(m[1]);
    }
    return names;
  }

  /** The collision note (severity 3): what collided, why (a preloaded
   * environment larger than the header), and the way out (rename). Neutral on
   * purpose: lean4game and the proof sheets run this front door, and nothing
   * is offered (D1). */
  function collisionNote(headerLine, names) {
    const shown = names.slice(0, 3).join(", ");
    const first = names[0].replace(/^.*\./, "");
    return {
      range: { start: { line: headerLine.line, character: 0 }, end: { line: headerLine.line, character: headerLine.length } },
      severity: 3,
      source: "QED64",
      message:
        `Already declared in the preloaded environment: ${shown}. ` +
        `This session serves your header from an environment that can contain more modules than the header imports, so a name one of those modules declares is taken here even if your imports would not bring it in. ` +
        `Rename yours (e.g. My${first}).`,
    };
  }

  function initialState() {
    return {
      phase: "booting", // booting | ready (loop closed) | open | dead
      initialize: null, // the client's initialize request, cached for the loop start / a replay
      queue: [], // frames from script load until the loop is open
      // Outbound frames held while the ring is parked (§2.4: didChange
      // coalesces, newest wins). Scope note: only frames that ARRIVE after the
      // host reports the park are coalesced here; frames already in the
      // host's FIFO behind the parked item are written one by one. That is
      // the day-5 subset of §6 amendment 8, not the full "any queued didChange"
      // semantics — a later pass may drain the host FIFO into this backlog.
      backlog: [],
      ringBusy: false,
      doc: null, // {uri, languageId, version} in CLIENT version space
      base: 0, // worker version = client version + base (§2.2(b) rebasing)
      lastVersion: -1, // last worker-space version written (didOpen / didChange)
      // {version, processing} from the last $/lean/fileProgress, in WORKER
      // version space (the raw frame, before the inbound shift): `ready` is
      // decided by `progress.version === lastVersion`, which no re-open can
      // fake — a drain reported for the previous document is < the new
      // lastVersion, so a level switch onto a live loop reads `elaborating`
      // until the FileWorker drains the NEW version (§2.2(e); review fix 2).
      progress: null,
      header: null, // the last $/qed64/headerStatus params (per header setup, not per version — §2.2(e))
      // {names, version} while the FileWorker's last publish for the document
      // reported names already declared under a COVERED header (§3 row 8);
      // null after a clean burst. Client version space, like `version`.
      collision: null,
      headerLine: { line: 0, length: 1 }, // where the collision note sits (from the text the worker holds)
      importLines: new Set(), // line indices that are imports (same text); completion there is failed fast
      dropped: 0,
    };
  }

  function out(state) {
    return { state, ringWrites: [], replies: [], startLoop: false, statusDelta: null };
  }

  /** Same message with every numeric version field shifted by `delta` —
   * `params.textDocument.version` (didChange, fileProgress) and
   * `params.version` (publishDiagnostics, ileanInfo*, headerStatus,
   * waitForDiagnostics). `mkLspOutputChannel` drops notifications with
   * `version < maxDocVersion` (FileWorker.lean:602) and lean4game re-opens a
   * fresh model at version 1 per level, so without the shift every
   * diagnostic after a level switch would be filtered as stale. */
  function shiftVersions(msg, delta) {
    if (delta === 0 || !msg.params || typeof msg.params !== "object") return msg;
    const p = msg.params;
    let params = p;
    if (typeof p.version === "number") params = { ...params, version: p.version + delta };
    if (p.textDocument && typeof p.textDocument.version === "number") {
      params = { ...params, textDocument: { ...p.textDocument, version: p.textDocument.version + delta } };
    }
    return params === p ? msg : { ...msg, params };
  }

  /** Append a frame to a held list. While the worker cannot take an edit
   * right now (loop closed, ring parked) only the NEWEST document content
   * matters, at the arrival position of that newest frame (§6 first pass 8):
   * a didChange replaces any held didChange; a didOpen replaces any held
   * didOpen AND didChange (those described the previous document — replaying
   * them after the open would overwrite the new document with old text). */
  function enqueue(list, item) {
    const m = item.msg.method;
    const kept = m === DID_CHANGE
      ? list.filter((q) => q.msg.method !== DID_CHANGE)
      : m === DID_OPEN
        ? list.filter((q) => q.msg.method !== DID_CHANGE && q.msg.method !== DID_OPEN)
        : list.slice();
    kept.push(item);
    return kept;
  }

  /** Write one outbound frame: rebase its versions, remember the document
   * version it carries, and either hand it to the ring or park it. */
  function emit(s, r, msg) {
    if (msg.method === DID_CHANGE && msg.params && msg.params.textDocument) {
      const v = msg.params.textDocument.version;
      if (typeof v === "number") {
        if (s.doc) s.doc = { ...s.doc, version: v };
        s.lastVersion = v + s.base;
      }
      const c = Array.isArray(msg.params.contentChanges) ? msg.params.contentChanges[0] : null;
      if (c && typeof c.text === "string" && c.range === undefined) { s.headerLine = headerLineOf(c.text); s.importLines = importLinesOf(c.text); }
    }
    const wire = shiftVersions(msg, s.base);
    if (s.ringBusy) s.backlog = enqueue(s.backlog, { msg: wire });
    else r.ringWrites.push(wire);
  }

  function initializeResponse(id) {
    return {
      jsonrpc: "2.0",
      id,
      result: { capabilities: SERVER_CAPABILITIES, serverInfo: { name: "QED64 wasm64 Lean Server", version: "0.1.0" } },
    };
  }

  /** One client frame through the machine (§2.4, per-frame rules). */
  function admit(s, r, msg, replay) {
    const isRequest = msg.id !== undefined && msg.method !== undefined;
    if (msg.method === "initialize" && isRequest) {
      // The FileWorker consumes `initialize` without ever answering it (that
      // is the watchdog's job in a native setup): answer here from the table,
      // cache it for the loop start. A replay (the relay re-sending after a
      // reboot) is cached only — the client already holds its answer.
      s.initialize = msg;
      if (!replay) r.replies.push(initializeResponse(msg.id));
      return;
    }
    if (msg.method === "shutdown" && isRequest) {
      r.replies.push({ jsonrpc: "2.0", id: msg.id, result: null });
      return;
    }
    if (isRequest && msg.method === "textDocument/completion") {
      // Two completions the FileWorker cannot answer are failed fast with
      // ContentModified (-32801, which clients swallow as "ask again later")
      // instead of being held — Monaco's suggest widget awaits every
      // provider, so one held LSP completion hides the client-side
      // import-path items for the whole gesture:
      //   (a) on an import line, whatever the header state: the wasm worker
      //       has no module inventory (K3), the client provider has the
      //       manifests. Decided by POSITION, so it cannot race the
      //       headerStatus that a keystroke's own header change is still
      //       producing (measured: import-completion widget=false while the
      //       refused status was in flight).
      //   (b) anywhere while the header is REFUSED: no environment to
      //       answer from.
      const pos = msg.params && msg.params.position;
      const onImport = !!pos && s.importLines.has(pos.line);
      if (onImport || (s.header && s.header.mode === "refused")) {
        s.dropped += 1;
        r.replies.push({ jsonrpc: "2.0", id: msg.id, error: { code: -32801, message: onImport
          ? "QED64: import-path completion is answered client-side; the worker has no module inventory"
          : "QED64: the header is unresolved; completion is unavailable until it resolves" } });
        return;
      }
    }
    if (s.phase === "dead") {
      s.dropped += 1;
      return;
    }
    if (msg.method === DID_OPEN) {
      const td = msg.params && msg.params.textDocument;
      if (!td || typeof td.version !== "number") {
        s.dropped += 1;
        return;
      }
      if (s.phase === "open") {
        // Re-open on a live loop (lean4game's next level, the relay's replay
        // onto a loop a queued didOpen already started): the FileWorker owns
        // one document, so this becomes a full-text didChange; the version
        // continues the worker's sequence and later client versions are
        // rebased by the same offset both ways (§6 second pass 1).
        // `progress` is left as is on purpose: it is in worker space, and the
        // emit below bumps lastVersion past it, so the phase is `elaborating`
        // (never a false `ready`) until the new version's drain arrives.
        s.base = s.lastVersion + 1 - td.version;
        s.doc = { uri: td.uri, languageId: td.languageId, version: td.version };
        emit(s, r, { jsonrpc: "2.0", method: DID_CHANGE, params: { textDocument: { uri: td.uri, version: td.version }, contentChanges: [{ text: td.text }] } });
        return;
      }
      if (s.phase === "ready") {
        // The opening sequence: the FileWorker reads `initialize` then
        // `didOpen` DIRECTLY and nothing may come between them.
        const init = s.initialize;
        s.base = 0;
        s.doc = { uri: td.uri, languageId: td.languageId, version: td.version };
        s.lastVersion = td.version;
        s.headerLine = headerLineOf(td.text);
        s.importLines = importLinesOf(td.text);
        s.phase = "open";
        r.startLoop = true;
        r.ringWrites.push({ jsonrpc: "2.0", id: init ? init.id : 0, method: "initialize", params: init && init.params ? init.params : {} });
        r.ringWrites.push(msg);
        drain(s, r);
        return;
      }
      s.queue = enqueue(s.queue, { msg, replay });
      return;
    }
    if (!isRequest && msg.method !== undefined && !FORWARDED_NOTIFICATIONS.has(msg.method)) {
      // exit, initialized, $/setTrace, workspace/*, didClose, didSave, …
      s.dropped += 1;
      return;
    }
    if (s.phase !== "open") {
      s.queue = enqueue(s.queue, { msg, replay });
      return;
    }
    if (msg.method === DID_CHANGE) {
      const v = msg.params && msg.params.textDocument ? msg.params.textDocument.version : undefined;
      // A change at or below the document's version is already in the text
      // the worker holds (the didOpen that opened the loop, or the relay's
      // replayed didOpen): replaying it would regress the worker's document
      // (bug class 6). Client versions are monotonic, so this only ever
      // fires for frames queued before an open.
      if (typeof v === "number" && s.doc && v <= s.doc.version) {
        s.dropped += 1;
        return;
      }
    }
    emit(s, r, msg);
  }

  /** Replay the held queue through the same rules, in order. Frames that
   * still cannot go (the runtime booted but no didOpen yet) re-queue; the
   * didOpen branch drains those before continuing with the frames behind it,
   * so a request queued ahead of the open lands after the opening sequence. */
  function drain(s, r) {
    const pending = s.queue;
    s.queue = [];
    for (const q of pending) admit(s, r, q.msg, q.replay);
  }

  function phaseOf(s) {
    if (s.phase === "dead") return "dead";
    if (s.phase === "booting") return "booting";
    if (s.phase === "ready" || !s.progress || !s.doc) return "starting";
    // `ready` iff fileProgress drained at the last version WRITTEN (worker
    // space on both sides, so a re-open's rebase cannot alias an old drain)
    // AND the last header verdict for this setup is not a refusal (§2.2(e);
    // §6 first pass 12). A body keystroke takes Lean's `unchanged` path and
    // emits no headerStatus, so the verdict is per header setup, not per version.
    if (s.progress.version === s.lastVersion && (s.progress.processing === 0 || s.progress.fatal)) {
      // A fatal-error progress entry means the header failed (a refusal, or an
      // import error) — the document is settled, not elaborating.
      return (s.header && s.header.mode === "refused") || s.progress.fatal ? "headerRefused" : "ready";
    }
    return "elaborating";
  }

  function statusOf(s) {
    return { phase: phaseOf(s), version: s.doc ? s.doc.version : null, header: s.header, collision: s.collision, dropped: s.dropped };
  }

  /**
   * @param state the previous state (not mutated)
   * @param frame one of
   *   {kind:"client", msg, replay?}  a JSON-RPC message from the page
   *   {kind:"server", msg}           a frame decoded from the FileWorker's stdout
   *   {kind:"booted"}                the runtime finished booting (Booting → Ready)
   *   {kind:"ring", busy}            the host's stdin ring parked / drained
   *   {kind:"died"}                  the one death fact (W2)
   */
  function step(state, frame) {
    const s = { ...state, queue: state.queue, backlog: state.backlog };
    const r = out(s);
    switch (frame.kind) {
      case "client":
        admit(s, r, frame.msg, frame.replay === true);
        break;
      case "server": {
        const raw = frame.msg.params; // worker version space — what `progress` stores
        let msg = shiftVersions(frame.msg, -s.base);
        const p = msg.params;
        if (msg.method === PUBLISH_DIAGNOSTICS && p && Array.isArray(p.diagnostics) && s.doc) {
          // The FileWorker owns exactly one document, so every publish is for
          // the current one. An "exact" session cannot collide (the header's
          // own closure declares nothing of the user's), so only a COVERED
          // verdict turns "already declared" into the umbrella note — and not
          // when the header is the umbrella itself under an alias name (see
          // UMBRELLA_ALIASES). Any later burst without a collision clears the
          // fact (the note is a whole-document replacement and goes with it —
          // HARDENING #42).
          const offerable = s.header && s.header.mode === "covered" && !aliasOnlyKey(s.header.key);
          const names = offerable ? collidingNames(p.diagnostics) : [];
          if (names.length > 0) {
            s.collision = { names, version: typeof p.version === "number" ? p.version : s.doc.version };
            // A new frame, not a mutation of the input (step is pure).
            msg = { ...msg, params: { ...p, diagnostics: [...p.diagnostics, collisionNote(s.headerLine, names)] } };
          } else {
            s.collision = null;
          }
        } else if (msg.method === "$/lean/fileProgress" && raw && raw.textDocument && typeof raw.textDocument.version === "number") {
          // FileProgressKind: 1 = processing, 2 = fatalError. After a refused header the
        // FileWorker reports ONE kind-2 entry for the whole file and never clears it,
        // so a drain that counts entries never comes and the phase would sit at
        // "elaborating" forever (measured: unresolvable-import-composition, and a
        // fresh page booting with a persisted bogus header). Fatal entries are
        // terminal, not work in flight.
        const entries = Array.isArray(raw.processing) ? raw.processing : [];
        s.progress = { version: raw.textDocument.version, processing: entries.filter((e) => !e || e.kind !== 2).length, fatal: entries.some((e) => e && e.kind === 2) };
        } else if (msg.method === "$/qed64/headerStatus" && p) {
          s.header = p;
        }
        r.replies.push(msg);
        break;
      }
      case "booted":
        if (s.phase === "booting") {
          s.phase = "ready";
          drain(s, r);
        }
        break;
      case "ring":
        s.ringBusy = frame.busy === true;
        if (!s.ringBusy && s.backlog.length > 0) {
          for (const q of s.backlog) r.ringWrites.push(q.msg);
          s.backlog = [];
        }
        break;
      case "died":
        s.phase = "dead";
        // Frames held for a parked ring would otherwise be flushed onto the
        // dead ring when the host's pump finds its queue emptied by the death
        // and reports the park over — a spurious refusal on a session that no
        // longer exists. The relay replays the latest text on the next one.
        s.backlog = [];
        break;
      default:
        break;
    }
    r.statusDelta = statusOf(s);
    return r;
  }

  // REVISION: see lsp-frames.js (the worker scripts move together).
  root.Qed64LspFrontDoor = { initialState, step, statusOf, SERVER_CAPABILITIES, FORWARDED_NOTIFICATIONS, UMBRELLA_ALIASES, REVISION: "1" };
})(globalThis);
