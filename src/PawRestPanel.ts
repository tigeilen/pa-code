import * as vscode from 'vscode';
import { ConfigManager, TM1EnvironmentConfig } from './ConfigManager';
import { OAuthSessionManager } from './OAuthSessionManager';
import { PawRestMethod, TM1Service } from './TM1Service';

const PAW_REST_METHODS = new Set<PawRestMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export function parsePawRequestBody(method: PawRestMethod, rawBody: string): any {
    if (method === 'GET' || !rawBody.trim()) {
        return undefined;
    }
    try {
        return JSON.parse(rawBody);
    } catch (error: any) {
        throw new Error(`Request body must be valid JSON: ${error.message}`);
    }
}

export class PawRestPanel {
    private static readonly panels = new Map<string, PawRestPanel>();
    private readonly disposables: vscode.Disposable[] = [];
    private lastResponse = '';

    private constructor(
        private readonly panel: vscode.WebviewPanel,
        private readonly environment: TM1EnvironmentConfig
    ) {
        panel.webview.html = this.getHtml();
        panel.onDidDispose(() => this.dispose(), null, this.disposables);
        panel.webview.onDidReceiveMessage(message => this.onMessage(message), null, this.disposables);
    }

    public static async render(environmentName?: string): Promise<void> {
        const environments = (ConfigManager.getConfig().environments || [])
            .filter(env => env.connectionType === 'pawRest');
        if (environments.length === 0) {
            vscode.window.showInformationMessage('No PAW REST connection is configured. Add one in PA-Code Settings first.');
            return;
        }

        if (!environmentName) {
            environmentName = environments.length === 1
                ? environments[0].name
                : await vscode.window.showQuickPick(
                    environments.map(env => env.name),
                    { placeHolder: 'Open the PAW REST API Explorer for which connection?' }
                );
        }
        if (!environmentName) {
            return;
        }

        const environment = environments.find(env => env.name === environmentName);
        if (!environment) {
            vscode.window.showErrorMessage(`PAW REST connection '${environmentName}' was not found.`);
            return;
        }

        const existing = PawRestPanel.panels.get(environment.name);
        if (existing) {
            existing.panel.reveal(vscode.ViewColumn.One);
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'paCodePawRestExplorer',
            `PAW REST - ${environment.name}`,
            vscode.ViewColumn.One,
            { enableScripts: true, retainContextWhenHidden: true }
        );
        PawRestPanel.panels.set(environment.name, new PawRestPanel(panel, environment));
    }

    private async onMessage(message: any): Promise<void> {
        switch (message.command) {
            case 'init':
                this.post('initialized', {
                    environmentName: this.environment.name,
                    pawUrl: this.environment.oauthPawUrl || ''
                });
                return;
            case 'openDocs':
                await vscode.env.openExternal(vscode.Uri.parse(
                    'https://www.ibm.com/docs/en/planning-analytics/2.1.0?topic=workspace-planning-analytics-rest-api'
                ));
                return;
            case 'copyResponse':
                await vscode.env.clipboard.writeText(this.lastResponse);
                this.post('copied', {});
                return;
            case 'request':
                await this.executeRequest(message);
                return;
        }
    }

    private async executeRequest(message: any): Promise<void> {
        const method = String(message.method || '').toUpperCase() as PawRestMethod;
        if (!PAW_REST_METHODS.has(method)) {
            this.post('requestFailed', { message: `Unsupported HTTP method '${method}'.` });
            return;
        }

        try {
            const body = parsePawRequestBody(method, String(message.body || ''));
            const sessions = OAuthSessionManager.getInstance();
            const tm1 = TM1Service.getInstance();
            const started = Date.now();
            let authHeader = await sessions.getAuthHeader(this.environment, { interactive: true });
            let response = await tm1.requestPawApi(
                this.environment.oauthPawUrl || '',
                authHeader,
                method,
                String(message.path || ''),
                body,
                this.environment.timeout,
                { security: this.environment }
            );

            if (response.status === 401) {
                authHeader = await sessions.getAuthHeader(this.environment, { interactive: false, forceRefresh: true });
                response = await tm1.requestPawApi(
                    this.environment.oauthPawUrl || '',
                    authHeader,
                    method,
                    String(message.path || ''),
                    body,
                    this.environment.timeout,
                    { security: this.environment }
                );
            }

            this.lastResponse = typeof response.data === 'string'
                ? response.data
                : JSON.stringify(response.data ?? null, null, 2);
            this.post('response', {
                ...response,
                durationMs: Date.now() - started,
                ok: response.status >= 200 && response.status < 300
            });
        } catch (error: any) {
            this.post('requestFailed', { message: error.message || String(error) });
        }
    }

    private post(command: string, data: Record<string, any>): void {
        this.panel.webview.postMessage({ command, ...data });
    }

    private dispose(): void {
        PawRestPanel.panels.delete(this.environment.name);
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
<title>PAW REST API Explorer</title>
<style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 18px 22px 28px; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); font-size: 13px; }
    .header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 18px; }
    h1 { margin: 0 0 4px; font-size: 20px; }
    .sub, .hint { color: var(--vscode-descriptionForeground); }
    .sub code { color: var(--vscode-textLink-foreground); }
    .card { border: 1px solid var(--vscode-panel-border, #444); border-radius: 8px; padding: 14px; margin-bottom: 14px; background: var(--vscode-editorWidget-background, transparent); }
    label { display: block; font-weight: 600; margin-bottom: 5px; }
    select, input, textarea { width: 100%; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, #555); padding: 7px 8px; border-radius: 3px; font-family: var(--vscode-editor-font-family); }
    textarea { min-height: 150px; resize: vertical; }
    .request-line { display: grid; grid-template-columns: 110px minmax(240px, 1fr) auto; gap: 8px; align-items: end; }
    .preset-line { display: grid; grid-template-columns: minmax(240px, 1fr) auto; gap: 8px; margin-bottom: 12px; }
    button { border: 0; border-radius: 3px; padding: 8px 13px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
    button:disabled { opacity: .5; cursor: default; }
    .body-wrap { margin-top: 12px; }
    .warning { border-left: 3px solid var(--vscode-editorWarning-foreground, #cca700); padding: 7px 10px; margin-bottom: 14px; background: rgba(204,167,0,.08); }
    .response-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
    .status { font-weight: 600; }
    .status.ok { color: var(--vscode-testing-iconPassed, #73c991); }
    .status.error { color: var(--vscode-testing-iconFailed, #f14c4c); }
    pre { min-height: 220px; max-height: 55vh; overflow: auto; margin: 0; padding: 12px; border: 1px solid var(--vscode-panel-border, #444); border-radius: 4px; background: var(--vscode-textCodeBlock-background); white-space: pre-wrap; word-break: break-word; font-family: var(--vscode-editor-font-family); font-size: 12px; }
    .headers { margin: 8px 0; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); font-size: 11px; white-space: pre-wrap; }
    @media (max-width: 720px) { .request-line { grid-template-columns: 1fr; } }
</style>
</head>
<body>
    <div class="header">
        <div>
            <h1>PAW REST API Explorer</h1>
            <div class="sub"><span id="environment"></span> &middot; <code id="pawUrl"></code></div>
        </div>
        <button class="secondary" id="docs">IBM API documentation</button>
    </div>

    <div class="warning">Requests run with your PAW OAuth identity and its permissions. POST, PUT, PATCH and DELETE can change Workspace content or administration data.</div>

    <div class="card">
        <div class="preset-line">
            <div>
                <label for="preset">Documented endpoint</label>
                <select id="preset">
                    <option value="GET|/api/v1/Ping">PAW: Ping</option>
                    <option value="GET|/api/v1/health">PAW: Health</option>
                    <option value="GET|/api/v1/tm1/Servers">Databases: List TM1 servers</option>
                    <option value="GET|/api/v1/content/assets(path='shared')/assets">Content: Shared assets</option>
                    <option value="GET|/api/v1/content/assets(path='personal')/assets">Content: Personal assets</option>
                    <option value="GET|/api/v1/content/assets(path='users')/assets">Content: Users folder assets</option>
                    <option value="GET|/api/v1/content/assettypes">Content: Asset types</option>
                    <option value="GET|/api/v1/content/users">Administration: Users</option>
                    <option value="GET|/api/v1/content/groups">Administration: Groups</option>
                </select>
            </div>
            <button class="secondary" id="applyPreset">Use endpoint</button>
        </div>
        <div class="request-line">
            <div>
                <label for="method">Method</label>
                <select id="method">
                    <option>GET</option><option>POST</option><option>PUT</option><option>PATCH</option><option>DELETE</option>
                </select>
            </div>
            <div>
                <label for="path">PAW API path</label>
                <input id="path" value="/api/v1/Ping" spellcheck="false">
            </div>
            <button id="send">Send request</button>
        </div>
        <div class="body-wrap" id="bodyWrap">
            <label for="body">JSON request body</label>
            <textarea id="body" spellcheck="false" placeholder='{"key": "value"}'></textarea>
            <div class="hint">Only relative paths under <code>/api/v1/</code> are accepted. OAuth credentials are added automatically and are never shown here.</div>
        </div>
    </div>

    <div class="card">
        <div class="response-head">
            <div class="status" id="status">Ready</div>
            <button class="secondary" id="copy" disabled>Copy response</button>
        </div>
        <div class="headers" id="headers"></div>
        <pre id="response">Choose an endpoint or enter a custom PAW API path, then send the request.</pre>
    </div>

<script>
    const vscode = acquireVsCodeApi();
    const method = document.getElementById('method');
    const path = document.getElementById('path');
    const body = document.getElementById('body');
    const bodyWrap = document.getElementById('bodyWrap');
    const send = document.getElementById('send');
    const status = document.getElementById('status');
    const headers = document.getElementById('headers');
    const response = document.getElementById('response');
    const copy = document.getElementById('copy');

    function syncBody() {
        bodyWrap.style.display = method.value === 'GET' ? 'none' : 'block';
    }
    function applyPreset() {
        const parts = document.getElementById('preset').value.split('|');
        method.value = parts.shift();
        path.value = parts.join('|');
        syncBody();
    }
    function setBusy(busy) {
        send.disabled = busy;
        send.textContent = busy ? 'Sending...' : 'Send request';
    }
    function stringify(data) {
        if (typeof data === 'string') return data;
        try { return JSON.stringify(data === undefined ? null : data, null, 2); }
        catch (_) { return String(data); }
    }

    method.addEventListener('change', syncBody);
    document.getElementById('applyPreset').addEventListener('click', applyPreset);
    document.getElementById('docs').addEventListener('click', function(){ vscode.postMessage({ command: 'openDocs' }); });
    copy.addEventListener('click', function(){ vscode.postMessage({ command: 'copyResponse' }); });
    send.addEventListener('click', function(){
        if (method.value === 'DELETE' && !confirm('Send this DELETE request? This operation may be irreversible.')) return;
        setBusy(true);
        status.className = 'status';
        status.textContent = 'Sending ' + method.value + ' ' + path.value + '...';
        headers.textContent = '';
        vscode.postMessage({ command: 'request', method: method.value, path: path.value, body: body.value });
    });

    window.addEventListener('message', function(event){
        const message = event.data;
        if (message.command === 'initialized') {
            document.getElementById('environment').textContent = message.environmentName;
            document.getElementById('pawUrl').textContent = message.pawUrl;
        } else if (message.command === 'response') {
            setBusy(false);
            status.className = 'status ' + (message.ok ? 'ok' : 'error');
            status.textContent = 'HTTP ' + message.status + (message.statusText ? ' ' + message.statusText : '') + ' - ' + message.durationMs + ' ms';
            headers.textContent = Object.entries(message.headers || {}).map(function(entry){ return entry[0] + ': ' + entry[1]; }).join('\\n');
            response.textContent = stringify(message.data);
            copy.disabled = false;
        } else if (message.command === 'requestFailed') {
            setBusy(false);
            status.className = 'status error';
            status.textContent = 'Request failed';
            response.textContent = message.message;
            copy.disabled = true;
        } else if (message.command === 'copied') {
            status.textContent = status.textContent + ' - copied';
        }
    });

    syncBody();
    vscode.postMessage({ command: 'init' });
</script>
</body>
</html>`;
    }
}
