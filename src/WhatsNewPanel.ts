import * as vscode from 'vscode';

/**
 * Shows a "What's New" webview once after the extension is updated to a new
 * version (similar to VS Code's release notes). The last shown version is kept
 * in globalState so it only appears once per update.
 */
export class WhatsNewPanel {
    private static readonly STATE_KEY = 'pa-code.lastWhatsNewVersion';

    /** Opens the What's New page if the installed version changed since last shown. */
    public static maybeShow(context: vscode.ExtensionContext) {
        const current = (context.extension.packageJSON.version as string) || '';
        const last = context.globalState.get<string>(WhatsNewPanel.STATE_KEY);
        if (current && current !== last) {
            // Only surface the highlights for feature releases (x.y.0) or first install.
            WhatsNewPanel.show(current);
            context.globalState.update(WhatsNewPanel.STATE_KEY, current);
        }
    }

    /** Opens the What's New page unconditionally (used by the command). */
    public static show(version: string) {
        const christmasEnabled = vscode.workspace.getConfiguration('pa-code').get<boolean>('christmasEdition.enabled', true);
        const panel = vscode.window.createWebviewPanel(
            'paCodeWhatsNew',
            christmasEnabled ? 'PA-Code Christmas Edition' : `What's New in PA-Code ${version}`,
            vscode.ViewColumn.One,
            { enableScripts: true, retainContextWhenHidden: true }
        );
        panel.webview.html = WhatsNewPanel.html(version, christmasEnabled);
    }

    private static html(version: string, christmasEnabled: boolean): string {
        const heading = christmasEnabled ? 'PA-Code wishes you and your family a Merry Christmas and a Happy New Year' : `What's New in PA-Code ${version}`;
        const holidayTheme = christmasEnabled ? `
        .snow { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
        .flake { position:absolute; top:-20px; width:8px; height:8px; border-radius:50%; background:rgba(255,255,255,.9); animation: fall linear infinite; }
        @keyframes fall { 0% { transform: translateY(0px) scale(.8); opacity:0; } 10% { opacity:1; } 100% { transform: translateY(110vh) scale(1.2); opacity:0; } }
        .hero .festive { color:#f8d57e; text-shadow: 0 0 20px rgba(250, 204, 53, .4); }
        .card.feature { border-color: #d64545; box-shadow: 0 0 0 1px rgba(214,69,69,.7) inset; }
        .card .sub { color: #f8d57e; }
        ` : '';
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; script-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
${holidayTheme}
:root {
    --fg: var(--vscode-foreground);
    --bg: var(--vscode-editor-background);
    --muted: var(--vscode-descriptionForeground, #999);
    --accent: var(--vscode-textLink-foreground, #3794ff);
    --card: var(--vscode-editorWidget-background, #252526);
    --border: var(--vscode-panel-border, #333);
    --badge: var(--vscode-badge-background, #4d4d4d);
    --badge-fg: var(--vscode-badge-foreground, #fff);
}
* { box-sizing: border-box; }
body { font-family: var(--vscode-font-family); color: var(--fg); background: var(--bg); margin: 0; padding: 0; }
.topbar { display:flex; align-items:center; justify-content:center; gap:14px; padding:14px; border-bottom:1px solid var(--border); position:sticky; top:0; background:var(--bg); z-index:5; }
.dots { display:flex; gap:8px; }
.dot { width:10px; height:10px; border-radius:50%; background:var(--border); border:none; cursor:pointer; padding:0; }
.dot.active { background:var(--accent); }
.navbtn { background:var(--card); color:var(--fg); border:1px solid var(--border); border-radius:8px; width:34px; height:34px; font-size:16px; cursor:pointer; }
.navbtn:disabled { opacity:.35; cursor:default; }
.viewport { overflow:hidden; }
.track { display:flex; transition: transform .3s ease; }
.slide { min-width:100%; padding: 28px 26px 40px; }
.wrap { max-width: 900px; margin: 0 auto; }
.hero { text-align:center; margin-bottom: 22px; }
.hero .pill { display:inline-block; background:var(--badge); color:var(--badge-fg); border-radius:999px; padding:3px 12px; font-size:12px; letter-spacing:.5px; }
.hero h1 { margin: 12px 0 6px; font-size: 26px; }
.hero p { color: var(--muted); margin: 0; font-size: 14px; }
.card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px 18px; margin:16px 0; }
.card.feature { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
.card h2 { margin:0 0 4px; font-size:17px; display:flex; align-items:center; gap:8px; }
.card .sub { color:var(--muted); font-size:12px; margin:0 0 10px; }
ul { margin:0; padding-left:18px; }
li { margin:6px 0; line-height:1.5; }
li strong { color: var(--fg); }
.emoji { font-size:19px; }
code { background: rgba(127,127,127,0.18); padding:1px 5px; border-radius:4px; font-size:12px; }
.hint { text-align:center; color:var(--muted); font-size:12px; margin:14px 0 26px; }
</style>
</head>
<body>
${christmasEnabled ? '<div class="snow" id="snow"></div>' : ''}
<div class="topbar">
    <button class="navbtn" id="prev" title="Previous version">&lsaquo;</button>
    <div class="dots" id="dots"></div>
    <button class="navbtn" id="next" title="Next version">&rsaquo;</button>
</div>
<div class="viewport">
    <div class="track" id="track">

        <!-- SLIDE 0 -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.1.0</span>
                    <h1>PAW-Style Data Modeling</h1>
                    <p>A full Data Model Explorer with a Subset Editor and a Cube Viewer — right inside VS Code.</p>
                </div>
                <div class="card">
                    <h2><span class="emoji">🌳</span> Data Model Explorer</h2>
                    <p class="sub">Navigate your TM1 model the way you know it</p>
                    <ul>
                        <li><strong>Standard TM1 layout</strong> per instance: Cubes, Dimensions, Processes, Chores and Control Objects.</li>
                        <li><strong>Expandable cubes</strong> reveal their Dimensions, Views and Rules.</li>
                        <li><strong>One click</strong> on a dimension, hierarchy or subset opens the Subset Editor; a view opens the Cube Viewer.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🧮</span> Subset / Dimension Editor</h2>
                    <p class="sub">A PAW-style two-column editor</p>
                    <ul>
                        <li><strong>Available members</strong> and <strong>Current set</strong> as full hierarchy trees with expand/collapse, virtualized for very large dimensions.</li>
                        <li><strong>Transfer &amp; select</strong> with drag &amp; drop, Ctrl/Shift multi-select, and add/keep/remove actions.</li>
                        <li><strong>Aliases, attributes and filters</strong> (Name / Level / attribute values) with an editable <strong>MDX engine</strong>.</li>
                        <li><strong>Save</strong> as a static or dynamic (MDX) subset — Public or Private — or push straight into a Cube Viewer axis with <em>Use in Cube View</em>.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">📊</span> Cube Viewer</h2>
                    <p class="sub">A pivot grid with data entry</p>
                    <ul>
                        <li><strong>Pivot &amp; nest</strong> dimensions across Context, Rows and Columns with drag &amp; drop; nested headers merge repeated parent labels.</li>
                        <li><strong>Drill down</strong> consolidations, toggle <strong>zero suppression</strong>, and see <strong>aliases</strong> in headers.</li>
                        <li><strong>Data entry / writeback</strong> straight to TM1; rule-calculated cells are highlighted and read-only.</li>
                        <li><strong>Save &amp; open views</strong> on the server, and inspect the generated <strong>MDX</strong> anytime.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 1 -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.2.0</span>
                    <h1>New Connection Methods</h1>
                    <p>Sign in to Planning Analytics Workspace and to Windows-integrated TM1 servers.</p>
                </div>
                <div class="card">
                    <h2><span class="emoji">🔐</span> OAuth 2.0 for Planning Analytics Workspace</h2>
                    <p class="sub">Connect to PAW and its PAW-routed TM1 databases</p>
                    <ul>
                        <li><strong>Browser sign-in</strong> via the OAuth Authorization Code flow — the token is received on a local loopback callback.</li>
                        <li><strong>Configure once</strong> in the environment dialog: PAW Base URL, Client ID, Client Secret, Callback Port (with a ready-to-register callback URL) and an optional TM1 database.</li>
                        <li><strong>Secret kept safe</strong> in VS Code SecretStorage — never in the project file.</li>
                        <li><strong>Cached &amp; silently refreshed tokens</strong> mean you rarely sign in again, even after a restart. Reset them with <code>PA-Code: Clear Stored OAuth Credentials</code>.</li>
                        <li><strong>Database discovery</strong>: if no database is set, pa-code lists the available TM1 servers and lets you pick one.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🪟</span> Windows Integrated Login (Security Mode 3)</h2>
                    <p class="sub">For TM1 servers running IntegratedSecurityMode 3</p>
                    <ul>
                        <li>Sign in with your <strong>Windows / AD credentials</strong> (e.g. <code>user@domain</code>), sent via Basic auth with no CAM namespace.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 2 -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.3.0</span>
                    <h1>Productivity, Safety &amp; UX</h1>
                    <p>Collaborative, conflict-safe editing plus a batch of workflow and UI improvements.</p>
                </div>
                <div class="card">
                    <h2><span class="emoji">🛡️</span> Two-way conflict protection</h2>
                    <p class="sub">Never lose server-side or local changes again</p>
                    <ul>
                        <li><strong>Safe save</strong>: if a process/rule changed on the server since you opened it, you get <em>Overwrite Server / Show Diff / Cancel</em> instead of a silent overwrite.</li>
                        <li><strong>Safe pull</strong>: locally-changed files are kept, not overwritten — pa-code reports them and lets you take the server version on demand.</li>
                        <li><strong>Offline protection</strong> toggle per file (<code>O</code> badge) — excluded from Pull.</li>
                        <li><strong>Consistent conflict dialogs</strong> everywhere (clear title, detail line, safe → compare → destructive buttons).</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">✍️</span> Process editing</h2>
                    <ul>
                        <li><strong>Permanent open</strong> (no preview tab), plus <strong>Delete</strong> and <strong>Rename</strong> a process from the tree.</li>
                        <li><strong>Code folding</strong> for <code>.ti</code>: #SECTION tabs, #JSON_PROPERTIES, #Region/#EndRegion and generated #****Begin/End blocks.</li>
                        <li><strong>Pretty SQL</strong>: the ODBC query is a multi-line editor with a <em>Format SQL</em> button.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🔌</span> Offline / manual-publish workflow</h2>
                    <ul>
                        <li><strong>Auto-Push toggle</strong> in the status bar: turn off pushing on save to edit offline and commit to git…</li>
                        <li>…then <strong>Publish Changed Files</strong> pushes everything at once, with the same conflict guard.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🚚</span> Deployment Assistant</h2>
                    <ul>
                        <li><strong>Multi-select</strong> browser (checkbox list + filter + Select All) to add many objects at once.</li>
                        <li><strong>Load from Log</strong>: reuse a previous deployment set to re-deploy or promote it.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">⚙️</span> Environment &amp; tree</h2>
                    <ul>
                        <li><strong>Test Connection</strong> button and a per-environment <strong>Request Timeout</strong> for slow servers, in a modernized dialog.</li>
                        <li><strong>Control Objects search</strong> works again in every category; <strong>Pull always includes control objects</strong>; MDX Wizard View Builder fixed.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 3 (headline: MCP) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.4.0 · HEADLINE</span>
                    <h1>🤖 Built-in MCP Server</h1>
                    <p>Give AI agents live, structured context about your TM1 model — natively, from the extension.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">✨</span> A real Model Context Protocol server</h2>
                    <p class="sub">Fully integrated — no separate install, no subprocess, no extra config</p>
                    <ul>
                        <li>pa-code now <strong>registers a real MCP server directly with VS Code</strong>. It runs <strong>in-process</strong> and <strong>reuses your live, authenticated TM1 connection</strong> (Basic / CAM / OAuth) — so there is no second connection layer and no duplicated credentials.</li>
                        <li><strong>Why it matters:</strong> it gives the VS Code Copilot agent — and any MCP-compatible client such as Claude Desktop — <strong>live context about your model</strong> (cubes, dimensions, processes, rules), so the AI truly understands your TM1 database before it helps you read, explain or change code.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🧰</span> 23 read-only tools</h2>
                    <p class="sub">The agent can inspect and analyze your model on its own</p>
                    <ul>
                        <li><strong>Discover &amp; inspect</strong>: list cubes, dimensions, processes, hierarchies, views, subsets; get process code &amp; parameters, cube rules, cube dimensions, dimension elements, server info.</li>
                        <li><strong>Analyze</strong>: regex-search across all TI code, find where a cube/dimension is used, search elements, sample cube members, read a view's data, run read-only MDX.</li>
                        <li><strong>Operate (read)</strong>: list threads, message log, chores, and the latest error log of a failed process — great for debugging with the agent.</li>
                        <li><strong>Strictly read-only</strong>: the AI never mutates your model. Writing back stays your deliberate pull/push.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">📎</span> Resources &amp; <span class="emoji">💬</span> Prompts</h2>
                    <ul>
                        <li><strong>Resources</strong> (<code>tm1://…</code>) bring live content into a chat prompt — a process' code, a cube's rules or dimensions, server info — with templates and name auto-completion. Attach them with <code>#</code>.</li>
                        <li><strong>Prompts</strong> pull the right context automatically: <em>Explain TI Process</em>, <em>Review Cube Rules</em>, <em>Impact Analysis</em>.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🔒</span> Secure &amp; how to use it</h2>
                    <ul>
                        <li><strong>Secure by design</strong>: loopback-only, a per-session bearer token on every request, DNS-rebinding protection, capped payloads — and read-only.</li>
                        <li><strong>Use it</strong>: open Copilot Chat in <strong>Agent mode</strong> → the TM1 tools appear automatically (or via the Tools picker). Reference resources with <code>#</code> and run prompts as <code>/mcp…</code> commands. Toggle everything with <code>pa-code.mcpServer.enabled</code>.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 4 (headline: 3.5.0 Lineage) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.5.0 · HEADLINE</span>
                    <h1>🔗 Lineage, Fixes &amp; Improvements</h1>
                    <p>A new dependency Lineage view — plus a wave of bug fixes and improvements across the editors, search and IntelliSense.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🌐</span> Process &amp; Rule Lineage <span class="emoji">✨</span></h2>
                    <p class="sub">Right-click a process or cube → <em>Show Lineage</em> (or the Command Palette)</p>
                    <ul>
                        <li><strong>Process call tree</strong>: recursively follows <code>ExecuteProcess</code>/<code>RunProcess</code> to any depth (resolving literal names and simple variables); processes missing on the server are flagged red.</li>
                        <li><strong>Cube rule lineage</strong>: the cubes a cube reads via <code>DB</code>/<code>CellValueN/S</code> (blue), <code>ATTRS</code>/<code>ATTRN</code> dimensions (orange), cubes that <strong>feed into</strong> it (green) and cubes <strong>it feeds</strong> (purple). Draws instantly; the feed-in scan runs after and is cached.</li>
                        <li><strong>Interactive</strong>: click any box to re-root, with <strong>Back / Forward</strong> history; each lineage opens in its own tab.</li>
                        <li><strong>Run analysis from <code>tm1server.log</code></strong>: pick a look-back window and, for a chosen run, see how often each process ran, its average/total runtime and where it errored — read from the log (<strong>English &amp; German</strong>, chore-triggered runs too).</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🚀</span> New features</h2>
                    <ul>
                        <li><strong>Rules IntelliSense</strong>: signature help, function hover, and cube / element / attribute pickers inside <code>DB</code>/<code>CellValue</code> and left-side <code>[ … ]</code> rule areas.</li>
                        <li><strong>Set Editor</strong>: a <strong>searchable</strong> attribute-column picker and a PAW-style <strong>⚖ Weights</strong> column for consolidation weights.</li>
                        <li><strong>Cube Viewer</strong>: edit the MDX directly, a <strong>📂 Views</strong> picker inside the viewer, and <strong>Overwrite-on-save</strong> for views.</li>
                        <li><strong>Search Views &amp; Subsets</strong> in the tree.</li>
                        <li><strong>Connections stored in VS Code</strong> by default (per-connection <em>workspace</em> or <em>global</em> scope), with a configurable location for a legacy <code>tm1-project.json</code>.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🛠️</span> Improvements</h2>
                    <ul>
                        <li><strong>Cube Viewer</strong>: MDX <strong>Format / Minify</strong> (now in the Set Editor too), and <strong>Apply edited MDX in place</strong> — even when dimensions move between Rows, Columns and Context.</li>
                        <li><strong>Deployment Assistant</strong>: the <strong>Source</strong> instance is hidden from the <strong>Target</strong> list, plus a <strong>Refresh Connections</strong> button.</li>
                        <li><strong>Cube name in view tabs</strong>, live instance-level <strong>search</strong> (no Enter to confirm), and consistent <strong>accordion</strong> styling.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🐞</span> Bug fixes</h2>
                    <ul>
                        <li><strong>No more false “changed on the server” conflicts</strong> when saving a process — TM1's hidden, auto-generated Variables are no longer treated as changes.</li>
                        <li><strong>Process variables you add via JSON Properties now appear in PAW</strong> (and no longer trigger a false “variable already exists”), thanks to writing them in the canonical shape PAW expects.</li>
                        <li><strong>Complete IBM 2.0/2.1 function coverage</strong>: 233 functions now highlighted and 132 added to IntelliSense (fixes <code>DTYPE</code>, <code>ViewExtractSkipConsolidatedStringsSet</code>…).</li>
                        <li><strong>Removed the dead clear-search icon</strong> at instance level (connected instances no longer show a second, do-nothing <code>X</code>).</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 5 (headline: 3.6.0) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.6.0 · HEADLINE</span>
                    <h1>✍️ MDX Editor, Viewer upgrades &amp; more</h1>
                    <p>A big release: a full MDX Editor with an embedded Wizard, major Cube Viewer &amp; Subset Editor upgrades, per-environment local storage, and a rebuilt Server Log.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">✍️</span> MDX Editor <span class="emoji">✨</span></h2>
                    <p class="sub">In both the Cube Viewer and the Subset Editor — open it with the <strong>MDX</strong> button</p>
                    <ul>
                        <li><strong>Split-view editor docked beside the grid</strong> (no more modal): pretty-printed by default, resizable, with a <strong>Live</strong> toggle, <strong>Undo / Redo</strong>, and <strong>Apply / Format / Minify / Copy / Save as View</strong>.</li>
                        <li><strong>Searchable, collapsible Functions List</strong> (Logical, Member, Numeric, Set, Property, String, Miscellaneous, TM1) and ready-made <strong>Examples</strong> — click to insert at the cursor.</li>
                        <li><strong>🔧 Wizard toggle</strong> expands a visual builder (View Builder in the Cube Viewer, Subset Builder in the Subset Editor) that writes into the <strong>same MDX field</strong>, <strong>reconstructed from your current view</strong>, with changes flowing to the grid live. <strong>Reset</strong>, a <strong>Control objects</strong> filter and a capped <strong>Level</strong> input included.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">📊</span> Cube Viewer &amp; Subset Editor</h2>
                    <ul>
                        <li><strong>Keep / hide elements in the grid</strong> (PAW-style): <strong>double-click</strong> to keep only an element, or <strong>right-click</strong> a header for <em>Keep only</em>, <em>Hide</em>, <em>Drill down / up</em>, and <em>Edit subset in Subset Editor</em> — kept <strong>in sync</strong> with the Subset Editor.</li>
                        <li><strong>Correct layout for empty views</strong>: the Cube Viewer reads the native view definition, so empty / zero-suppressed views keep their real row/column dimensions and subsets instead of collapsing into Context.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">💾</span> Local Storage</h2>
                    <ul>
                        <li><strong>Per-environment file storage</strong> — set in <strong>Settings → Environments</strong> (and shown in the overview table).</li>
                        <li><strong>Browse-only mode</strong> (storage off): open processes/rules with <strong>no files or folders created</strong> — the tab shows the object name, with syntax highlighting, and <strong>Ctrl+S pushes straight to the server</strong>. Keep a repo Dev-only while Test/Prod stay connected.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">📜</span> Server Log</h2>
                    <ul>
                        <li>A <strong>rebuilt log viewer</strong>: full-text <strong>search</strong>, <strong>Level</strong> &amp; <strong>Logger</strong> filters, a <strong>time range</strong>, <strong>live tail</strong>, <strong>Load older</strong>, <strong>Export</strong>, plus a <strong>Thread</strong> column and readable timestamps.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🛠️</span> Fixes &amp; improvements</h2>
                    <ul>
                        <li><strong>Disconnect closes the instance's tabs</strong> instead of leaving "not connected" panels.</li>
                        <li><strong>Bulk Delete</strong> now covers <strong>Chores, Cubes and Dimensions</strong> (with confirmation) and a Control-objects filter.</li>
                        <li>Clearing Rows or Columns no longer fails with <em>"Sequence gap in selection axes"</em>.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 6 (headline: 3.7.0) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.7.0 · HEADLINE</span>
                    <h1>🤖 AI model building &amp; admin power tools</h1>
                    <p>Let an AI agent build a whole TM1 model through the MCP server — plus Arc-style power tools: a TI console, user impersonation, and a pre-save rule syntax check. Now with a Git-friendly workflow and connection help.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🤖</span> MCP Server — write / model-building tools</h2>
                    <p class="sub">Enable with the setting <code>pa-code.mcpServer.mode</code> = <strong>readwrite</strong> (read-only stays the default)</p>
                    <ul>
                        <li>The built-in MCP server can now <strong>create and manipulate TM1 objects</strong> — dimensions, hierarchies, elements, consolidations, cubes, rules, TI processes, views, subsets, chores, security — so an <strong>AI agent can build an entire model</strong> (e.g. from a spreadsheet), not just read it.</li>
                        <li><strong>Safe by design</strong>: write tools appear only in read/write mode, and destructive actions (deletes, cell writes, rule replacement, process/chore execution) require a <strong>confirm</strong> argument that repeats the target name.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">⌨️</span> TI Console (one-liner)</h2>
                    <ul>
                        <li>Run a <strong>single TI statement</strong> — e.g. <code>CubeProcessFeeders('Balancesheet');</code> — without creating a process. pa-code makes a temporary process, runs it and deletes it. Open from <strong>Quick Actions</strong>, the instance right-click menu, or the terminal icon; press <code>Ctrl+Enter</code> to run.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">👤</span> Impersonation — view TM1 as another user</h2>
                    <ul>
                        <li><strong>See the model exactly as a user does</strong> — their cubes, cell contents, elements and rights. pa-code opens a real <strong>impersonated session</strong>, so the server applies that user's security. A <strong>status-bar badge</strong> shows who you're impersonating; <strong>Stop Impersonating</strong> switches back. In <strong>Quick Actions</strong> and the instance menu. (TM1 v11, Basic/API-key connections.)</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">✅</span> Rule syntax check before saving</h2>
                    <ul>
                        <li><strong>Check Rule Syntax</strong> validates your <code>.rux</code> rules <strong>without saving and without re-feeding</strong> the real cube — it compiles them on an empty throwaway cube and reports errors inline. So you save the real cube only once, with correct rules. Button in the rule editor toolbar (or right-click / command palette).</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🔀</span> Git-friendly workflow</h2>
                    <ul>
                        <li><strong>Per-environment “Pull on connect”</strong> (Settings → Environments): <strong>Ask</strong> (default), <strong>Always</strong>, or <strong>Never</strong> — so if your files come from Git you can stop the server version being pulled over your branch.</li>
                        <li><strong>No more phantom Git changes</strong>: opening a process/rule no longer flips line endings or triggers a false <em>“changed on the server”</em> prompt. Files are written LF-only and left untouched when unchanged, so Source Control stays clean until you actually edit something.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🔌</span> Connection help</h2>
                    <ul>
                        <li><strong>New “Connection examples” helper</strong> in the Settings dialog: ready-to-copy setups for on-prem v11, PA on Cloud, <strong>PA as a Service (v12) with an API key</strong>, and PAW OAuth — including the exact v12 URL shape (<code>…/api/&lt;tenant&gt;/v0/tm1/&lt;database&gt;</code>) and the common 401 causes.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 7 (headline: 3.7.5) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.8.0 · HEADLINE</span>
                    <h1>🎉 Open source & more delightful</h1>
                    <p>PA-Code is now open source under the Apache License 2.0 — plus little moments of joy (celebrate successful runs) and a batch of feedback fixes for the TI Console, rule check and lineage.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🔓</span> Now open source (Apache-2.0)</h2>
                    <p class="sub">A community project you and your company can review, adopt and contribute to</p>
                    <ul>
                        <li>PA-Code is now developed in the open under the <strong>Apache License 2.0</strong> — permissive, enterprise-friendly, with an explicit patent grant.</li>
                        <li>Contributions are welcome — see <code>CONTRIBUTING.md</code> (lightweight DCO sign-off). Companies can freely review the code for security.</li>
                    </ul>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🎈</span> Celebrate a successful process</h2>
                    <p class="sub">Inspired by Streamlit's <code>st.balloons</code> — opt-in via <code>pa-code.delight.celebrateProcessSuccess</code></p>
                    <ul>
                        <li>When a TI process finishes successfully, a short <strong>animated toast</strong> plays and then leaves a <strong>persistent</strong> success message.</li>
                        <li>Pick the style with <code>pa-code.delight.celebrationStyle</code>: <strong>balloons</strong> (rising balloons), <strong>fireworks</strong> (rockets → burst), or <strong>panel</strong> (a floating balloons webview).</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">✨</span> Everyday delight (on by default)</h2>
                    <ul>
                        <li><strong>Fun success messages</strong> — a random cheerful phrase (“🎯 Nailed it!”, “🔥 Crushed it!”) instead of the plain text.</li>
                        <li><strong>Daily greeting</strong> — a time-of-day welcome the first time you connect each day.</li>
                        <li><strong>Progress personality</strong> — playful text during <strong>Pull All</strong>. Each is individually toggleable under <code>pa-code.delight.*</code>.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🛠️</span> Feedback fixes</h2>
                    <ul>
                        <li><strong>Rule check</strong> no longer fails with <em>“Could not find one or more dimensions”</em> for cubes whose dimension names contain spaces.</li>
                        <li><strong>TI Console autocomplete wraps around</strong> — ↑ on the first entry jumps to the last, and ↓ on the last back to the first.</li>
                        <li><strong>Lineage</strong> shows a <strong>breadcrumb trail</strong> and supports <strong>Alt+← / Alt+→</strong>, so you can always step back from a dead-end object.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 8 (headline: 3.8.4) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.8.4 · HEADLINE</span>
                    <h1>🧭 Easier setup, a richer Subset Editor & community fixes</h1>
                    <p>A guided wizard for creating connections, a much more capable Subset Editor, handy workflow shortcuts, and the first batch of GitHub community fixes — rolled up from 3.8.2 → 3.8.4.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🧭</span> Guided environment setup <span class="emoji">✨</span></h2>
                    <p class="sub">New in 3.8.4 — create a connection step by step, without the guesswork</p>
                    <ul>
                        <li><strong>Step-by-step wizard</strong> on <em>+ Add Environment</em>: pick a connection type (on-prem / single / cloud / v12) from plain-language cards, and we only ask for what that type needs.</li>
                        <li><strong>Smart defaults &amp; help</strong>: the local folder is prefilled from the name, authentication methods are filtered to the connection type, and each option is explained inline. Clickable steps + a Test Connection button before you create.</li>
                        <li><strong>Cleaner Edit window</strong>: folder &amp; pull-on-connect are hidden for browse-only connections, and auth methods match the connection type.</li>
                    </ul>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🧩</span> Subset Editor, leveled up</h2>
                    <p class="sub">3.8.3</p>
                    <ul>
                        <li><strong>Precise transfers</strong>: insert a member only, <strong>member + direct children (1 level)</strong>, or <strong>member + all descendants</strong>, plus a PAW-style <strong>Replace set</strong> button.</li>
                        <li><strong>Dynamic MDX</strong>: a <em>Dynamic</em> toggle writes live expressions (<code>…Children</code> / <code>Descendants(…)</code>) instead of a static list.</li>
                        <li><strong>Format</strong> now lays out <code>{ … }</code> member lists one per line, <strong>Sort</strong> cycles ascending → descending → hierarchical, and the MDX editor stays in sync as you edit the set.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🧰</span> Workflow &amp; editor niceties</h2>
                    <ul>
                        <li><strong>Copy Process</strong> — right-click a process to duplicate it under a new name (3.8.3).</li>
                        <li><strong>Click to connect</strong> — clicking a disconnected instance connects it directly (3.8.3).</li>
                        <li><strong>Go to TM1 Line</strong> shortcut <code>Ctrl+Alt+G</code>, <strong>Thread Viewer: Disconnect</strong> a session (not just kill), and <strong>Create Rule</strong> on a cube that has none (3.8.2).</li>
                        <li><strong>Readable light themes</strong> and a <strong>delete-on-server prompt</strong> when you remove a local <code>.ti</code> file (3.8.2).</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🐞</span> Community fixes (GitHub issues)</h2>
                    <ul>
                        <li><strong>Lineage shows all call levels</strong> — deeply nested sub-process calls are no longer missing (#2).</li>
                        <li><strong>CAM/SSO to databases on another host</strong> — PA-Code connects to the host each database registered with, with clearer network-vs-auth errors and a connection log (#6).</li>
                        <li><strong>“Generated Statements” protection</strong> — saving warns (but never blocks copy&amp;paste) when the GUI-managed block was removed (#1).</li>
                        <li><strong>Browse-only mode</strong> — running processes, favorites, properties and full IntelliSense now work without local files.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 9 (headline: 3.8.5) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.8.5 · HEADLINE</span>
                    <h1>🧩 Now on Open VSX — PA-Code in IBM Bob &amp; other VS Code forks</h1>
                    <p>PA-Code is now published to the <strong>Open VSX Registry</strong>, so it installs straight from the marketplace in VS Code forks like <strong>IBM Bob</strong> — plus handy copy actions and a batch of ODBC &amp; theme fixes.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🌍</span> Available on Open VSX <span class="emoji">✨</span></h2>
                    <p class="sub">Install from the marketplace in forks that don't use the Microsoft Marketplace</p>
                    <ul>
                        <li>PA-Code can now be installed directly in <strong>IBM Bob</strong>, VSCodium, Cursor and other VS Code forks — no more manual VSIX.</li>
                        <li>Every future release is published to Open VSX automatically.</li>
                    </ul>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">📋</span> Copy actions</h2>
                    <ul>
                        <li><strong>Copy Name</strong> — right-click a tab (process, rule, Cube Viewer, Subset Editor) or a tree item (cubes, dimensions, hierarchies, views, subsets) to copy its name.</li>
                        <li><strong>Subset Editor: copy members</strong> — new <strong>⧉ Copy</strong> buttons copy the selected members (or all) to the clipboard, one per line; the MDX <strong>Copy</strong> button works now too.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🔌</span> ODBC datasource fixes</h2>
                    <ul>
                        <li>ODBC processes no longer show a <strong>false "differs from server"</strong> prompt on open/pull (the per-request encrypted password is excluded from the compare).</li>
                        <li><strong>Deployment keeps ODBC passwords working</strong> — the target's own password is preserved; for a brand-new target you get a clear note to set it once.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🎨</span> Theme &amp; workflow</h2>
                    <ul>
                        <li><strong>Readable light themes</strong> — TM1 syntax colors now adapt to your active theme (light vs dark) at runtime, for every theme.</li>
                        <li><strong>No more false "delete on server?" on branch switch</strong> — that behaviour is now opt-in via <code>pa-code.deleteOnServerWhenLocalDeleted</code>.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 10 (headline: 3.8.7) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.8.7 · HEADLINE</span>
                    <h1>🚀 Deploy your whole model — not just processes &amp; rules</h1>
                    <p>The Deployment Assistant now transports every TM1 object type, optionally copies cube data, and lets you save reusable deployment packages — plus multi-database PA SaaS (OAuth) sign-in with automatic token renewal.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">📦</span> Deployment Assistant for every object type <span class="emoji">✨</span></h2>
                    <p class="sub">Dimensions, cubes, views, subsets and applications — alongside TI processes and rules</p>
                    <ul>
                        <li><strong>Pick any mix in one session</strong> — each object type has its own pill with a live count.</li>
                        <li><strong>Dimensions</strong> carry their full structure (hierarchies, elements, edges) <strong>plus element attributes and their values</strong>; an existing dimension is updated <strong>additively</strong> (only what's missing is added).</li>
                        <li><strong>Cubes</strong> deploy their structure and rule, with an <strong>optional "copy cube data"</strong> toggle that bulk-writes the stored input (leaf) cells to the target. Consolidated and rule-calculated cells are skipped by design — the cube's own rule reproduces them on the target.</li>
                        <li><strong>Views</strong> are deployed <strong>self-contained</strong> — every axis subset is inlined, so they never fail on the target with "subset not found". <strong>Subsets</strong> and <strong>applications</strong> (folders, documents, links) transport too.</li>
                    </ul>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🗂️</span> Deployment packages</h2>
                    <p class="sub">Save a named set of objects and re-deploy it anytime</p>
                    <ul>
                        <li><strong>Save, reload, export and re-deploy</strong> a named package (stored in <code>.pa-code/deployment-packages.json</code>) with <strong>per-object notes</strong> and a timestamped <strong>deployment history</strong>.</li>
                        <li>The package bar is <strong>optional and collapsed by default</strong>, so quick one-off deployments stay simple.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🔐</span> PA SaaS (OAuth): one node per database &amp; token renewal</h2>
                    <p class="sub">Community contribution by <strong>@svartz</strong> — thank you! · OAuth environments only</p>
                    <ul>
                        <li><strong>One tree node per database</strong>: a blank Database field lists every database of the tenant after a single <strong>Sign in</strong>; a stored refresh token restores the list silently after a restart.</li>
                        <li><strong>Database-based naming</strong> for the tree node and the local sync folder, so code from two databases can't land in one folder.</li>
                        <li><strong>Automatic token renewal</strong> ~5 minutes before expiry while connected, plus a silent 401-retry — so a lapsed PA SaaS session recovers transparently.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 11 (headline: 3.9.0) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.9.0 · HEADLINE</span>
                    <h1>🧩 Smarter deployments, TM1 v12 logs &amp; PAW-exact processes</h1>
                    <p>Pull in a cube's dependencies with one click, read process logs on TM1 v12 / PA as a Service, clone environments — and process variables, parameters and ODBC datasources now save exactly the way PAW expects.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🔗</span> Deployment dependencies <span class="emoji">✨</span></h2>
                    <p class="sub">Add a cube or dimension — PA-Code offers what it needs (#15)</p>
                    <ul>
                        <li>Adding a <strong>cube</strong> suggests its <strong>rule</strong>, <strong>dimensions</strong>, <strong>views</strong> and the <strong>subsets</strong> of its dimensions; adding a <strong>dimension</strong> suggests its subsets. Rules and dimensions are pre-selected.</li>
                        <li><strong>Collapsible groups</strong> per cube/dimension and per category with counts and all/none links — long lists start collapsed.</li>
                        <li><strong>Search</strong> across all dependencies; a new <strong>Add Dependencies…</strong> button works on the whole list.</li>
                    </ul>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">📜</span> Server Log on TM1 v12 / PA as a Service</h2>
                    <p class="sub">v12 no longer exposes the message log via REST (#11)</p>
                    <ul>
                        <li>The Server Log now shows the <strong>process execution logs</strong> v12 writes for every run — searchable, filterable per process, with live tail. A banner explains the v12 behaviour.</li>
                        <li>Running a process on v12 no longer pops open a JSON log on success — use <strong>Show Log</strong>; failures still open it, now in readable form.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">⚙️</span> Processes save exactly like PAW</h2>
                    <ul>
                        <li><strong>Variables on Cube View / ASCII / ODBC datasources</strong> now show in PAW after adding or deleting them — PA-Code keeps PAW's per-variable settings (<code>VariablesUIData</code>) in sync. Existing Git files need no update.</li>
                        <li><strong>Parameters</strong> are written as <code>String</code> / <code>Numeric</code> with a matching value type (no more 1/2).</li>
                        <li><strong>ODBC datasources</strong> use PAW's field set (<code>userName</code>, <code>password</code>, <code>query</code>, <code>usesUnicode</code>).</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🧰</span> More</h2>
                    <ul>
                        <li><strong>Clone</strong> an environment from the settings list (#13).</li>
                        <li><strong>MCP endpoint</strong> no longer shows port 0 — a busy fixed port now reports a clear error (#14).</li>
                        <li>Wording: <strong>TM1 v12</strong> instead of “PA Engine” (#16) · refreshed PA-Code logo.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 12 (headline: 3.10.0) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.10.0 · HEADLINE</span>
                    <h1>📊 Spreadsheet editing in the Cube Viewer</h1>
                    <p>Resize columns, work with cell ranges, copy and paste like a spreadsheet, and enter values directly on consolidations with TM1 proportional spreading.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🧮</span> Multi-cell selection &amp; editing <span class="emoji">✨</span></h2>
                    <p class="sub">Fast planning input without editing every cell separately</p>
                    <ul>
                        <li><strong>Select ranges</strong> by dragging or with Shift; use Ctrl/Cmd to add individual cells.</li>
                        <li><strong>Copy and paste</strong> single values or tabular blocks with the native clipboard shortcuts. A single value is repeated across the selected range — ideal for flags and activations.</li>
                        <li><strong>Delete or Backspace</strong> clears all updateable cells in the selection, and writes are batched for a single refresh.</li>
                    </ul>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">↔️</span> Stable, resizable columns</h2>
                    <ul>
                        <li>Every data column starts at a <strong>consistent width</strong>; long strings no longer expand the whole grid.</li>
                        <li>Drag the handle below a column header to make it narrower or wider. The width stays stable during editing and refreshes.</li>
                        <li>Truncated values remain accessible on hover. Selecting a numeric cell shows its <strong>full, unrounded value</strong> in the status bar, and editing accepts high-precision decimal input.</li>
                    </ul>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">📈</span> Proportional spreading on consolidations</h2>
                    <p class="sub">Enter a total where you plan — TM1 distributes it to the writable leaves</p>
                    <ul>
                        <li>Consolidated cells now accept values through TM1's official <strong>proportional spreading</strong> action.</li>
                        <li>Spreading works for direct edits, paste operations and clearing a consolidated selection.</li>
                        <li>Rule-calculated cells remain read-only, and TM1 permission or validation errors are shown clearly.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🛠️</span> Workflow &amp; CAM improvements</h2>
                    <ul>
                        <li><strong>TI section CodeLens</strong> shows the TM1 line count and opens the existing Go to Line flow for that section (#19).</li>
                        <li><strong>Consistent View and Subset saving</strong> with Public/Private selection and visibility-aware overwrite checks (#18).</li>
                        <li><strong>CAM Browser SSO on Linux</strong> finds Chrome, Chromium, Brave or Edge and supports a custom executable path (#17).</li>
                        <li><strong>Secure certificate validation by default</strong>; ignoring browser certificate errors is now an explicit opt-in setting for trusted self-signed environments.</li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- SLIDE 13 (headline: 3.10.1) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">VERSION 3.10.1</span>
                    <h1>🛠️ Cube Viewer &amp; deployment refinements</h1>
                    <p>Cleaner long labels, adjustable row headers, reliable chore creation and more robust TM1 deployments.</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">📊</span> Professional Cube Viewer headers</h2>
                    <ul>
                        <li>Long row labels, column headers and cell values are now <strong>clipped with an ellipsis</strong> instead of overlapping neighboring cells.</li>
                        <li>The complete text remains available on hover.</li>
                        <li>Each row dimension now has its own <strong>resizable header width</strong>, remembered across refreshes.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🚚</span> More reliable deployments</h2>
                    <ul>
                        <li><strong>MDX views</strong> are created with the correct TM1 OData type (#20).</li>
                        <li>Cubes can be deployed to targets without the optional <strong>Sandbox dimension</strong>; genuinely missing required dimensions are reported clearly (#21).</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">⏱️</span> Chore creation fixed</h2>
                    <p>The Chore Manager now sends start times as the ISO date-time value expected by TM1 and validates invalid input before submitting it.</p>
                </div>
            </div>
        </section>

        <!-- SLIDE 14 (next release) -->
        <section class="slide">
            <div class="wrap">
                <div class="hero">
                    <span class="pill">${christmasEnabled ? 'CHRISTMAS EDITION · NEXT RELEASE' : `NEXT RELEASE · ${escapeHtml(version)}`}</span>
                    <h1 class="${christmasEnabled ? 'festive' : ''}">${christmasEnabled ? `🎄 ${heading}` : 'PAW REST & Christmas Edition'}</h1>
                    <p>${christmasEnabled ? 'May your cubes be merry, your rules be bright, and every process find its way through the snow.' : 'Connect through PAW REST and optionally add a festive touch to your PA-Code experience.'}</p>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🔌</span> PAW REST connection &amp; Feature Center</h2>
                    <p class="sub">Secure OAuth access to PAW-connected TM1 databases and PAW administration</p>
                    <ul>
                        <li>Sign in through PAW with <strong>OAuth Authorization Code and PKCE</strong>, then discover and open the connected TM1 databases.</li>
                        <li>Manage documented PAW APIs for availability, databases, backups, content, permissions, users, groups, roles, environments and quota from dedicated screens.</li>
                        <li>PAW connections validate TLS certificates by default and support an internal CA, capability checks and resilient database-discovery fallbacks.</li>
                    </ul>
                </div>
                <div class="card feature">
                    <h2><span class="emoji">🎅</span> Christmas Edition</h2>
                    <p class="sub">Enabled by default and fully optional</p>
                    <ul>
                        <li>Running processes cycle through <strong>festive progress animations</strong>, followed by process-aware Christmas success, warning or encouraging failure messages.</li>
                        <li>The What's New page comes alive with <strong>falling snow and seasonal colors</strong>.</li>
                        <li>Prefer the classic experience? Turn off <code>pa-code.christmasEdition.enabled</code> in Settings at any time.</li>
                    </ul>
                </div>
                <div class="card">
                    <h2><span class="emoji">🎁</span> A message from PA-Code</h2>
                    <p>Thank you for building, modeling and improving with PA-Code. We wish you and your family a Merry Christmas and a happy, healthy New Year!</p>
                </div>
            </div>
        </section>

    </div>
</div>
<div class="hint">Use ‹ / › or your arrow keys to browse between versions · Reopen anytime via <code>PA-Code: What's New</code></div>

<script>
(function(){
    var track = document.getElementById('track');
    var count = track.children.length;
    var idx = count - 1; // start on the newest version (the headline release)
    var prev = document.getElementById('prev');
    var next = document.getElementById('next');
    var dotsWrap = document.getElementById('dots');
    var dots = [];
    for (var i = 0; i < count; i++) {
        var d = document.createElement('button');
        d.className = 'dot';
        (function(n){ d.addEventListener('click', function(){ go(n); }); })(i);
        dotsWrap.appendChild(d);
        dots.push(d);
    }
    function render(){
        track.style.transform = 'translateX(' + (-idx * 100) + '%)';
        prev.disabled = idx === 0;
        next.disabled = idx === count - 1;
        for (var i = 0; i < dots.length; i++) { dots[i].className = 'dot' + (i === idx ? ' active' : ''); }
    }
    function go(i){ idx = Math.max(0, Math.min(count - 1, i)); render(); }
    prev.addEventListener('click', function(){ go(idx - 1); });
    next.addEventListener('click', function(){ go(idx + 1); });
    document.addEventListener('keydown', function(e){
        if (e.key === 'ArrowLeft') { go(idx - 1); }
        else if (e.key === 'ArrowRight') { go(idx + 1); }
    });
    if (document.getElementById('snow')) {
        var snow = document.getElementById('snow');
        for (var s = 0; s < 28; s++) {
            var flake = document.createElement('span');
            flake.className = 'flake';
            flake.style.left = (Math.random() * 100) + '%';
            flake.style.animationDuration = (8 + Math.random() * 9) + 's';
            flake.style.animationDelay = (Math.random() * 4) + 's';
            flake.style.opacity = (0.3 + Math.random() * 0.7).toString();
            snow.appendChild(flake);
        }
    }
    render();
})();
</script>
</body>
</html>`;
    }
}

function escapeHtml(s: string): string {
    return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
}
