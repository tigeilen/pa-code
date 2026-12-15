import * as vscode from 'vscode';
import { Buffer } from 'buffer';
import { ConfigManager, TM1EnvironmentConfig } from './ConfigManager';
import { OAuthSessionManager } from './OAuthSessionManager';
import { PAW_FEATURE_GROUPS, PAW_FEATURE_OPERATIONS, getPawFeatureOperation, resolvePawFeaturePath } from './PawRestFeatureCatalog';
import { PawRestPanel, parsePawRequestBody } from './PawRestPanel';
import { PawRestMethod, PawRestRequestOptions, PawRestResponse, TM1Service } from './TM1Service';

export class PawFeaturePanel {
    private static readonly panels = new Map<string, PawFeaturePanel>();
    private readonly disposables: vscode.Disposable[] = [];
    private lastResponse: string | Uint8Array = '';
    private lastSuggestedFileName = 'paw-response.json';

    private constructor(
        private readonly panel: vscode.WebviewPanel,
        private readonly environment: TM1EnvironmentConfig
    ) {
        panel.webview.html = this.getHtml();
        panel.onDidDispose(() => this.dispose(), null, this.disposables);
        panel.webview.onDidReceiveMessage(message => this.onMessage(message), null, this.disposables);
    }

    public static async render(environmentName?: string): Promise<void> {
        const environments = (ConfigManager.getConfig().environments || []).filter(env => env.connectionType === 'pawRest');
        if (environments.length === 0) {
            const openSettings = await vscode.window.showInformationMessage(
                'No PAW REST connection is configured. Create one with the Planning Analytics Workspace REST connection type.',
                'Open Settings'
            );
            if (openSettings === 'Open Settings') {
                await vscode.commands.executeCommand('pa-code.manageSettings');
            }
            return;
        }

        if (!environmentName) {
            environmentName = environments.length === 1
                ? environments[0].name
                : await vscode.window.showQuickPick(environments.map(env => env.name), {
                    placeHolder: 'Open the PAW API Feature Center for which connection?'
                });
        }
        if (!environmentName) {
            return;
        }

        const environment = environments.find(env => env.name === environmentName);
        if (!environment) {
            vscode.window.showErrorMessage(`PAW REST connection '${environmentName}' was not found.`);
            return;
        }

        const existing = PawFeaturePanel.panels.get(environment.name);
        if (existing) {
            existing.panel.reveal(vscode.ViewColumn.One);
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'paCodePawFeatureCenter',
            `PAW Feature Center - ${environment.name}`,
            vscode.ViewColumn.One,
            { enableScripts: true, retainContextWhenHidden: true }
        );
        PawFeaturePanel.panels.set(environment.name, new PawFeaturePanel(panel, environment));
    }

    private async onMessage(message: any): Promise<void> {
        switch (message.command) {
            case 'init':
                let capabilities;
                let capabilityError = '';
                try {
                    capabilities = await OAuthSessionManager.getInstance().ensureCapabilities(this.environment);
                } catch (error: any) {
                    capabilityError = error.message || String(error);
                }
                this.post('initialized', {
                    environmentName: this.environment.name,
                    pawUrl: this.environment.oauthPawUrl || '',
                    groups: PAW_FEATURE_GROUPS,
                    operations: PAW_FEATURE_OPERATIONS,
                    capabilities,
                    capabilityError
                });
                return;
            case 'execute':
                await this.executeOperation(message);
                return;
            case 'openAdvanced':
                await PawRestPanel.render(this.environment.name);
                return;
            case 'openDocs':
                await vscode.env.openExternal(vscode.Uri.parse(
                    'https://www.ibm.com/docs/en/planning-analytics/3.1.0?topic=workspace-planning-analytics-rest-api'
                ));
                return;
            case 'copyResponse':
                if (typeof this.lastResponse === 'string') {
                    await vscode.env.clipboard.writeText(this.lastResponse);
                    this.post('copied', {});
                }
                return;
            case 'saveResponse':
                await this.saveResponse();
                return;
        }
    }

    private async executeOperation(message: any): Promise<void> {
        const operation = getPawFeatureOperation(String(message.operationId || ''));
        if (!operation) {
            this.post('requestFailed', { message: 'The selected PAW operation is not available.' });
            return;
        }

        try {
            const path = resolvePawFeaturePath(operation, message.parameters || {});
            const body = this.parseBody(operation.method, String(message.body || ''), operation.contentType);
            if (operation.risk === 'destructive') {
                const parameters = message.parameters || {};
                const expected = String(
                    parameters.databaseName || parameters.fileName || parameters.userId
                    || parameters.groupId || parameters.assetId || this.environment.name
                );
                const typed = await vscode.window.showInputBox({
                    prompt: `Type '${expected}' to confirm ${operation.title}.`,
                    placeHolder: expected,
                    ignoreFocusOut: true,
                    validateInput: value => value === expected ? undefined : 'The confirmation value does not match.'
                });
                if (typed !== expected) {
                    this.post('requestCancelled', {});
                    return;
                }
                const confirmed = await vscode.window.showWarningMessage(
                    `${operation.title} can remove data or interrupt service. Continue?`,
                    { modal: true, detail: `${operation.method} ${path}` },
                    'Continue'
                );
                if (confirmed !== 'Continue') {
                    this.post('requestCancelled', {});
                    return;
                }
            }

            const options: PawRestRequestOptions = {
                contentType: operation.contentType,
                accept: operation.accept,
                responseType: operation.responseType,
                security: this.environment
            };
            const started = Date.now();
            const response = await this.requestWithOAuth(operation.method, path, body, options);
            const serialized = this.serializeResponse(response, operation.id);
            this.post('response', {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
                data: serialized.data,
                binary: serialized.binary,
                durationMs: Date.now() - started,
                ok: response.status >= 200 && response.status < 300
            });
        } catch (error: any) {
            this.post('requestFailed', { message: error.message || String(error) });
        }
    }

    private parseBody(method: PawRestMethod, rawBody: string, contentType?: string): any {
        if (method === 'GET' || !rawBody.trim()) {
            return undefined;
        }
        if (contentType && !contentType.toLowerCase().includes('json')) {
            return rawBody;
        }
        return parsePawRequestBody(method, rawBody);
    }

    private async requestWithOAuth(
        method: PawRestMethod,
        path: string,
        body: any,
        options: PawRestRequestOptions
    ): Promise<PawRestResponse> {
        const sessions = OAuthSessionManager.getInstance();
        const tm1 = TM1Service.getInstance();
        let authHeader = await sessions.getAuthHeader(this.environment, { interactive: true });
        let response = await tm1.requestPawApi(
            this.environment.oauthPawUrl || '', authHeader, method, path, body, this.environment.timeout, options
        );
        if (response.status === 401) {
            authHeader = await sessions.getAuthHeader(this.environment, { interactive: false, forceRefresh: true });
            response = await tm1.requestPawApi(
                this.environment.oauthPawUrl || '', authHeader, method, path, body, this.environment.timeout, options
            );
        }
        return response;
    }

    private serializeResponse(response: PawRestResponse, operationId: string): { data: any; binary: boolean } {
        if (Buffer.isBuffer(response.data) || response.data instanceof ArrayBuffer) {
            const bytes = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data);
            this.lastResponse = bytes;
            this.lastSuggestedFileName = operationId === 'backupDownload' ? 'tm1-backup.tgz' : 'paw-response.bin';
            return { data: `Binary response (${bytes.byteLength.toLocaleString()} bytes). Use Save response to write it to disk.`, binary: true };
        }

        const text = typeof response.data === 'string'
            ? response.data
            : JSON.stringify(response.data ?? null, null, 2);
        this.lastResponse = text;
        const contentType = response.headers['content-type'] || response.headers['Content-Type'] || '';
        this.lastSuggestedFileName = contentType.includes('csv') ? 'paw-export.csv' : 'paw-response.json';
        return { data: response.data, binary: false };
    }

    private async saveResponse(): Promise<void> {
        if (typeof this.lastResponse === 'string' ? !this.lastResponse : this.lastResponse.byteLength === 0) {
            return;
        }
        const target = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(this.lastSuggestedFileName),
            saveLabel: 'Save PAW response'
        });
        if (!target) {
            return;
        }
        const bytes = typeof this.lastResponse === 'string'
            ? Buffer.from(this.lastResponse, 'utf8')
            : this.lastResponse;
        await vscode.workspace.fs.writeFile(target, bytes);
        vscode.window.showInformationMessage(`PAW response saved to ${target.fsPath}.`);
    }

    private post(command: string, data: Record<string, any>): void {
        this.panel.webview.postMessage({ command, ...data });
    }

    private dispose(): void {
        PawFeaturePanel.panels.delete(this.environment.name);
        while (this.disposables.length) {
            this.disposables.pop()?.dispose();
        }
    }

    private getHtml(): string {
        return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>PAW API Feature Center</title>
<style>
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--vscode-foreground); background: var(--vscode-editor-background); font: 13px var(--vscode-font-family); }
    button, input, select, textarea { font: inherit; }
    button { border: 0; border-radius: 3px; padding: 7px 12px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
    button.danger { color: var(--vscode-button-foreground); background: var(--vscode-testing-iconFailed, #a1260d); }
    button:disabled { opacity: .5; cursor: default; }
    input, select, textarea { width: 100%; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, #555); border-radius: 3px; padding: 7px 8px; }
    textarea { min-height: 145px; resize: vertical; font-family: var(--vscode-editor-font-family); }
    code, pre { font-family: var(--vscode-editor-font-family); }
    .top { min-height: 64px; display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 12px 18px; border-bottom: 1px solid var(--vscode-panel-border, #444); }
    .top h1 { margin: 0 0 3px; font-size: 19px; }
    .muted { color: var(--vscode-descriptionForeground); }
    .layout { display: grid; grid-template-columns: 245px minmax(0, 1fr); min-height: calc(100vh - 65px); }
    nav { padding: 13px 10px; border-right: 1px solid var(--vscode-panel-border, #444); background: var(--vscode-sideBar-background); }
    .nav-item { width: 100%; display: block; text-align: left; margin-bottom: 3px; padding: 9px 10px; color: var(--vscode-sideBar-foreground); background: transparent; }
    .nav-item:hover { background: var(--vscode-list-hoverBackground); }
    .nav-item.active { color: var(--vscode-list-activeSelectionForeground); background: var(--vscode-list-activeSelectionBackground); }
    main { padding: 18px 22px 30px; overflow: auto; }
    .page-head { display: flex; justify-content: space-between; gap: 16px; align-items: end; margin-bottom: 15px; }
    .page-head h2 { margin: 0 0 4px; font-size: 18px; }
    .search { max-width: 290px; }
    .capabilities { display: flex; flex-wrap: wrap; gap: 7px; margin: 0 0 14px; }
    .capability { padding: 5px 8px; border: 1px solid var(--vscode-panel-border, #444); border-radius: 12px; font-size: 11px; }
    .operation-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; }
    .operation { text-align: left; min-height: 118px; padding: 12px; border: 1px solid var(--vscode-panel-border, #444); border-radius: 6px; color: var(--vscode-foreground); background: var(--vscode-editorWidget-background, transparent); }
    .operation:hover, .operation.selected { border-color: var(--vscode-focusBorder); background: var(--vscode-list-hoverBackground); }
    .operation-title { display: flex; align-items: center; gap: 7px; font-weight: 650; margin-bottom: 6px; }
    .badge { display: inline-block; border-radius: 10px; padding: 2px 7px; font-size: 10px; font-weight: 700; }
    .read { color: var(--vscode-testing-iconPassed, #73c991); background: rgba(115,201,145,.13); }
    .write { color: var(--vscode-editorWarning-foreground, #cca700); background: rgba(204,167,0,.13); }
    .destructive { color: var(--vscode-testing-iconFailed, #f14c4c); background: rgba(241,76,76,.13); }
    .workspace { margin-top: 16px; border: 1px solid var(--vscode-focusBorder); border-radius: 7px; overflow: hidden; }
    .workspace-head { padding: 12px 14px; background: var(--vscode-editorWidget-background); border-bottom: 1px solid var(--vscode-panel-border, #444); }
    .workspace-head h3 { margin: 0 0 4px; }
    .workspace-body { padding: 14px; }
    .fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; margin-bottom: 12px; }
    label { display: block; font-weight: 600; margin-bottom: 5px; }
    .path { padding: 8px 10px; margin-bottom: 12px; border-radius: 3px; color: var(--vscode-textPreformat-foreground); background: var(--vscode-textCodeBlock-background); overflow-wrap: anywhere; }
    .note { margin: 10px 0; padding: 8px 10px; border-left: 3px solid var(--vscode-editorWarning-foreground, #cca700); background: rgba(204,167,0,.08); }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .result { margin-top: 16px; }
    .result-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 7px; }
    .ok { color: var(--vscode-testing-iconPassed, #73c991); }
    .error { color: var(--vscode-testing-iconFailed, #f14c4c); }
    .table-wrap { max-height: 48vh; overflow: auto; border: 1px solid var(--vscode-panel-border, #444); }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th { position: sticky; top: 0; text-align: left; background: var(--vscode-editorWidget-background); z-index: 1; }
    th, td { padding: 7px 9px; border-bottom: 1px solid var(--vscode-panel-border, #333); max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    tbody tr { cursor: pointer; }
    tbody tr:hover { background: var(--vscode-list-hoverBackground); }
    pre { max-height: 45vh; overflow: auto; white-space: pre-wrap; word-break: break-word; margin: 0; padding: 12px; border: 1px solid var(--vscode-panel-border, #444); background: var(--vscode-textCodeBlock-background); }
    .hidden { display: none !important; }
    @media (max-width: 760px) { .layout { grid-template-columns: 1fr; } nav { border-right: 0; border-bottom: 1px solid var(--vscode-panel-border); } .top { align-items: flex-start; } }
</style>
</head>
<body>
<header class="top">
    <div><h1>PAW API Feature Center</h1><div class="muted"><span id="environment"></span> &middot; <span id="pawUrl"></span></div></div>
    <div class="actions"><button class="secondary" id="docs">IBM documentation</button><button class="secondary" id="advanced">Advanced API Explorer</button></div>
</header>
<div class="layout">
    <nav id="navigation"></nav>
    <main>
        <div class="page-head"><div><h2 id="groupTitle">Loading…</h2><div class="muted" id="groupDescription"></div></div><input class="search" id="search" placeholder="Filter actions…"></div>
        <div class="capabilities hidden" id="capabilities"></div>
        <div class="operation-grid" id="operations"></div>
        <section class="workspace hidden" id="workspace">
            <div class="workspace-head"><h3 id="operationTitle"></h3><div class="muted" id="operationDescription"></div></div>
            <div class="workspace-body">
                <div class="path" id="operationPath"></div>
                <div class="fields" id="fields"></div>
                <div id="payloadFieldsWrap" class="hidden"><label>Common payload fields</label><div class="fields" id="payloadFields"></div></div>
                <div id="bodyWrap" class="hidden"><label for="body">Request payload</label><textarea id="body" spellcheck="false"></textarea></div>
                <div class="note hidden" id="note"></div>
                <div class="actions"><button id="execute">Run operation</button></div>
                <div class="result hidden" id="result">
                    <div class="result-bar"><strong id="status"></strong><div class="actions"><button class="secondary" id="copy">Copy response</button><button class="secondary" id="save">Save response</button></div></div>
                    <div class="muted" id="headers"></div>
                    <div id="tableWrap" class="table-wrap hidden"><table><thead id="tableHead"></thead><tbody id="tableBody"></tbody></table></div>
                    <pre id="raw"></pre>
                </div>
            </div>
        </section>
    </main>
</div>
<script>
    const vscode = acquireVsCodeApi();
    let groups = [], operations = [], capabilities = null, capabilityError = '', activeGroup = 'overview', selectedOperation = null, selectedRow = null, lastData = null;
    const $ = id => document.getElementById(id);
    const navigation = $('navigation'), operationGrid = $('operations'), workspace = $('workspace');

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
    }
    function stringify(value) {
        if (typeof value === 'string') return value;
        try { return JSON.stringify(value === undefined ? null : value, null, 2); } catch (_) { return String(value); }
    }
    function renderNavigation() {
        navigation.innerHTML = groups.map(group => '<button class="nav-item ' + (group.id === activeGroup ? 'active' : '') + '" data-group="' + escapeHtml(group.id) + '">' + escapeHtml(group.title) + '</button>').join('');
        navigation.querySelectorAll('[data-group]').forEach(button => button.addEventListener('click', () => { activeGroup = button.dataset.group; selectedOperation = null; workspace.classList.add('hidden'); renderNavigation(); renderGroup(); }));
    }
    function renderGroup() {
        const group = groups.find(item => item.id === activeGroup);
        $('groupTitle').textContent = group ? group.title : '';
        $('groupDescription').textContent = group ? group.description : '';
        renderCapabilities();
        if (activeGroup === 'setup') {
            operationGrid.innerHTML = '<div class="operation" style="grid-column:1/-1;cursor:default"><div class="operation-title">1. Register an OAuth client in PAW</div><div class="muted">Allow scope <code>v0userContext</code> and register <code>http://127.0.0.1:53173/callback</code>, or the exact callback port selected in PA-Code. The browser flow uses PKCE S256.</div></div>'
                + '<div class="operation" style="cursor:default"><div class="operation-title">2. Enter the PAW host</div><div class="muted">Use a base URL such as <code>https://paw.company.com</code>. Do not append <code>/api</code> or <code>/oauth2</code>.</div></div>'
                + '<div class="operation" style="cursor:default"><div class="operation-title">3. Add client credentials</div><div class="muted">Enter the client ID and, for confidential clients, the secret. PA-Code stores the secret only in VS Code secure storage.</div></div>'
                + '<div class="operation" style="cursor:default"><div class="operation-title">4. Configure trust and discovery</div><div class="muted">Certificates are verified by default. For internal PKI, configure a PEM CA file. Optional Admin Host and manual database fallbacks are used only when PAW discovery is unavailable.</div></div>'
                + '<div class="operation" style="cursor:default"><div class="operation-title">5. Sign in and open features</div><div class="muted">Expand the PAW connection, complete browser sign-in, then right-click the environment and choose <b>Open PAW API Feature Center</b>.</div></div>';
            return;
        }
        if (activeGroup === 'advanced') {
            operationGrid.innerHTML = '<button class="operation" id="launchAdvanced"><div class="operation-title">Open Advanced API Explorer</div><div class="muted">Send a custom request to a documented same-origin /api/v1 endpoint. Absolute and external URLs remain blocked.</div></button>';
            $('launchAdvanced').addEventListener('click', () => vscode.postMessage({ command: 'openAdvanced' }));
            return;
        }
        const filter = $('search').value.trim().toLowerCase();
        const visible = operations.filter(operation => operation.group === activeGroup && (!filter || (operation.title + ' ' + operation.description).toLowerCase().includes(filter)));
        operationGrid.innerHTML = visible.map(operation => {
            const availability = operationCapability(operation);
            const disabled = availability && !availability.supported;
            return '<button class="operation ' + (selectedOperation && selectedOperation.id === operation.id ? 'selected' : '') + '" data-operation="' + escapeHtml(operation.id) + '" ' + (disabled ? 'disabled' : '') + '><div class="operation-title"><span class="badge ' + operation.risk + '">' + operation.method + '</span>' + escapeHtml(operation.title) + '</div><div class="muted">' + escapeHtml(operation.description) + '</div>' + (operation.minimumVersion ? '<div class="muted" style="margin-top:7px">' + escapeHtml(operation.minimumVersion) + '</div>' : '') + (disabled ? '<div class="error" style="margin-top:7px">' + escapeHtml(availability.message || ('Unavailable' + (availability.status ? ' · HTTP ' + availability.status : ''))) + '</div>' : '') + '</button>';
        }).join('');
        operationGrid.querySelectorAll('[data-operation]').forEach(button => button.addEventListener('click', () => selectOperation(button.dataset.operation)));
    }
    function operationCapability(operation) {
        if (!capabilities) return null;
        if (operation.group === 'content') return capabilities.content;
        if (operation.group === 'databases') return capabilities.databases;
        if (operation.group === 'users' || operation.group === 'groups' || operation.group === 'administration') return capabilities.useradmin;
        if (operation.id === 'ping' || operation.id === 'health') return capabilities.health;
        if (operation.id === 'tm1Servers') return capabilities.discovery;
        if (operation.id === 'contentTypes') return capabilities.content;
        return null;
    }
    function renderCapabilities() {
        const container = $('capabilities');
        if (!capabilities && !capabilityError) {
            container.classList.add('hidden');
            return;
        }
        container.classList.remove('hidden');
        if (capabilityError) {
            container.innerHTML = '<span class="capability error">Capability check failed: ' + escapeHtml(capabilityError) + '</span>';
            return;
        }
        const labels = { health: 'PAW health', discovery: 'TM1 discovery', content: 'Content', databases: 'Database admin', useradmin: 'User/group admin' };
        container.innerHTML = Object.entries(capabilities).map(entry => '<span class="capability ' + (entry[1].supported ? 'ok' : 'error') + '" title="' + escapeHtml(entry[1].message || '') + '">' + (entry[1].supported ? '✓ ' : '✕ ') + escapeHtml(labels[entry[0]] || entry[0]) + '</span>').join('');
    }
    function selectOperation(id) {
        selectedOperation = operations.find(operation => operation.id === id);
        if (!selectedOperation) return;
        renderGroup();
        workspace.classList.remove('hidden');
        $('operationTitle').textContent = selectedOperation.title;
        $('operationDescription').textContent = selectedOperation.description;
        $('operationPath').textContent = selectedOperation.method + ' ' + selectedOperation.path;
        $('fields').innerHTML = (selectedOperation.parameters || []).map(parameter => renderField(parameter)).join('');
        const hasBody = selectedOperation.method !== 'GET' && selectedOperation.bodyTemplate !== undefined;
        $('bodyWrap').classList.toggle('hidden', !hasBody);
        $('body').value = hasBody ? (typeof selectedOperation.bodyTemplate === 'string' ? selectedOperation.bodyTemplate : stringify(selectedOperation.bodyTemplate)) : '';
        renderPayloadFields(hasBody ? selectedOperation.bodyTemplate : undefined);
        $('note').classList.toggle('hidden', !selectedOperation.note);
        $('note').textContent = selectedOperation.note || '';
        $('execute').className = selectedOperation.risk === 'destructive' ? 'danger' : '';
        $('execute').textContent = selectedOperation.risk === 'destructive' ? 'Review and run destructive operation' : 'Run operation';
        $('result').classList.add('hidden');
        workspace.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    function renderPayloadFields(template) {
        const simple = template && typeof template === 'object' && !Array.isArray(template)
            ? Object.entries(template).filter(entry => entry[1] === null || ['string','number','boolean'].includes(typeof entry[1]))
            : [];
        $('payloadFieldsWrap').classList.toggle('hidden', simple.length === 0);
        $('payloadFields').innerHTML = simple.map(entry => {
            const value = entry[1];
            const input = typeof value === 'boolean'
                ? '<select data-body-field="' + escapeHtml(entry[0]) + '" data-body-type="boolean"><option value="false" ' + (!value ? 'selected' : '') + '>No</option><option value="true" ' + (value ? 'selected' : '') + '>Yes</option></select>'
                : '<input data-body-field="' + escapeHtml(entry[0]) + '" data-body-type="' + typeof value + '" type="' + (typeof value === 'number' ? 'number' : 'text') + '" value="' + escapeHtml(value) + '">';
            return '<div><label>' + escapeHtml(entry[0]) + '</label>' + input + '</div>';
        }).join('');
        document.querySelectorAll('[data-body-field]').forEach(input => input.addEventListener('input', () => {
            let payload;
            try { payload = JSON.parse($('body').value || '{}'); } catch (_) { return; }
            const type = input.dataset.bodyType;
            payload[input.dataset.bodyField] = type === 'boolean' ? input.value === 'true'
                : type === 'number' ? Number(input.value)
                    : input.value;
            $('body').value = stringify(payload);
        }));
    }
    function renderField(parameter) {
        const inferred = inferValue(parameter.name);
        const value = inferred !== '' ? inferred : (parameter.defaultValue ?? '');
        let input;
        if (parameter.type === 'select') {
            input = '<select data-param="' + escapeHtml(parameter.name) + '">' + (parameter.options || []).map(option => '<option ' + (String(value) === option ? 'selected' : '') + '>' + escapeHtml(option) + '</option>').join('') + '</select>';
        } else if (parameter.type === 'boolean') {
            input = '<select data-param="' + escapeHtml(parameter.name) + '"><option value="false" ' + (String(value) !== 'true' ? 'selected' : '') + '>No</option><option value="true" ' + (String(value) === 'true' ? 'selected' : '') + '>Yes</option></select>';
        } else {
            input = '<input data-param="' + escapeHtml(parameter.name) + '" type="' + (parameter.type === 'number' ? 'number' : 'text') + '" value="' + escapeHtml(value) + '" placeholder="' + escapeHtml(parameter.placeholder || '') + '">';
        }
        return '<div><label>' + escapeHtml(parameter.label) + (parameter.required === false ? ' (optional)' : '') + '</label>' + input + '</div>';
    }
    function inferValue(name) {
        if (!selectedRow || typeof selectedRow !== 'object') return '';
        const candidates = name === 'databaseName' ? ['databaseName','DatabaseName','name','Name']
            : name === 'fileName' ? ['fileName','FileName','name','Name']
            : name === 'userId' ? ['userId','UserId','id','ID','Id']
            : name === 'groupId' ? ['groupId','GroupId','id','ID','Id']
            : name === 'assetId' || name === 'targetId' || name === 'principalId' ? ['assetId','AssetId','id','ID','Id']
            : [name];
        for (const candidate of candidates) if (selectedRow[candidate] !== undefined) return String(selectedRow[candidate]);
        return '';
    }
    function collectParameters() {
        const result = {};
        document.querySelectorAll('[data-param]').forEach(input => { result[input.dataset.param] = input.value; });
        return result;
    }
    function toRows(data) {
        if (Array.isArray(data)) return data;
        if (!data || typeof data !== 'object') return [];
        for (const key of ['value','items','results','data','users','groups','assets','databases']) if (Array.isArray(data[key])) return data[key];
        return [];
    }
    function renderResult(data, binary) {
        lastData = data;
        const rows = binary ? [] : toRows(data);
        $('tableWrap').classList.toggle('hidden', rows.length === 0);
        $('raw').classList.toggle('hidden', rows.length > 0);
        if (!rows.length) { $('raw').textContent = stringify(data); return; }
        const columns = [];
        rows.slice(0, 50).forEach(row => { if (row && typeof row === 'object') Object.keys(row).forEach(key => { if (!columns.includes(key) && columns.length < 12) columns.push(key); }); });
        $('tableHead').innerHTML = '<tr>' + columns.map(column => '<th>' + escapeHtml(column) + '</th>').join('') + '</tr>';
        $('tableBody').innerHTML = rows.map((row, index) => '<tr data-row="' + index + '">' + columns.map(column => '<td title="' + escapeHtml(stringify(row?.[column])) + '">' + escapeHtml(typeof row?.[column] === 'object' ? stringify(row[column]) : row?.[column] ?? '') + '</td>').join('') + '</tr>').join('');
        $('tableBody').querySelectorAll('[data-row]').forEach(rowElement => rowElement.addEventListener('click', () => {
            selectedRow = rows[Number(rowElement.dataset.row)];
            $('raw').classList.remove('hidden');
            $('raw').textContent = stringify(selectedRow);
        }));
    }

    $('search').addEventListener('input', renderGroup);
    $('docs').addEventListener('click', () => vscode.postMessage({ command: 'openDocs' }));
    $('advanced').addEventListener('click', () => vscode.postMessage({ command: 'openAdvanced' }));
    $('copy').addEventListener('click', () => vscode.postMessage({ command: 'copyResponse' }));
    $('save').addEventListener('click', () => vscode.postMessage({ command: 'saveResponse' }));
    $('execute').addEventListener('click', () => {
        if (!selectedOperation) return;
        $('execute').disabled = true;
        $('execute').textContent = 'Running…';
        $('result').classList.remove('hidden');
        $('status').className = '';
        $('status').textContent = 'Sending request…';
        vscode.postMessage({ command: 'execute', operationId: selectedOperation.id, parameters: collectParameters(), body: $('body').value });
    });
    window.addEventListener('message', event => {
        const message = event.data;
        if (message.command === 'initialized') {
            groups = message.groups || []; operations = message.operations || [];
            capabilities = message.capabilities || null; capabilityError = message.capabilityError || '';
            $('environment').textContent = message.environmentName; $('pawUrl').textContent = message.pawUrl;
            renderNavigation(); renderGroup();
        } else if (message.command === 'response') {
            $('execute').disabled = false; $('execute').textContent = selectedOperation?.risk === 'destructive' ? 'Review and run destructive operation' : 'Run operation';
            $('status').className = message.ok ? 'ok' : 'error';
            $('status').textContent = 'HTTP ' + message.status + (message.statusText ? ' ' + message.statusText : '') + ' · ' + message.durationMs + ' ms';
            $('headers').textContent = Object.entries(message.headers || {}).map(entry => entry[0] + ': ' + entry[1]).join(' · ');
            $('copy').disabled = !!message.binary; renderResult(message.data, message.binary);
        } else if (message.command === 'requestFailed') {
            $('execute').disabled = false; $('execute').textContent = 'Run operation';
            $('result').classList.remove('hidden'); $('status').className = 'error'; $('status').textContent = 'Request failed';
            $('tableWrap').classList.add('hidden'); $('raw').classList.remove('hidden'); $('raw').textContent = message.message;
        } else if (message.command === 'requestCancelled') {
            $('execute').disabled = false; $('execute').textContent = 'Review and run destructive operation';
            $('result').classList.add('hidden');
        } else if (message.command === 'copied') {
            $('status').textContent += ' · copied';
        }
    });
    vscode.postMessage({ command: 'init' });
</script>
</body>
</html>`;
    }
}
