import axios from 'axios';
import * as https from 'https';
import * as http from 'http';
import * as dns from 'dns';
import { Buffer } from 'buffer';
import * as vscode from 'vscode';
import { URL } from 'url';
import { ProxyHelper } from './ProxyHelper';
// Pure-JS NTLM (NTLMv2) message builders used for Windows Integrated Login
// (TM1 IntegratedSecurityMode 2/3). js-md4 / des.js work on modern Node/OpenSSL 3.
import { createType1Message, decodeType2Message, createType3Message } from 'axios-ntlm/lib/ntlm';
// Optional native SPNEGO/Kerberos (SSO) for Kerberos-configured ISM 2/3 servers.
import { isKerberosAvailable, kerberosNegotiate } from './KerberosAuth';
import { PawCapabilityId, PawCapabilityMatrix } from './PawCapabilities';
import { formatPawRequestError, getPawTlsOptions, pawRequest, PawConnectionSecurity } from './PawHttpClient';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

export interface TM1Object { Name: string; }
export interface TM1ProcessContent { Prolog: string; Metadata: string; Data: string; Epilog: string; PropertiesJSON: string; }
export interface ProcessSyntaxError { LineNumber: number; Message: string; Procedure: string; }
export type PawRestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export interface PawRestResponse {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    data: any;
}
export interface PawRestRequestOptions {
    contentType?: string;
    accept?: string;
    responseType?: 'json' | 'text' | 'arraybuffer';
    security?: PawConnectionSecurity;
}
interface ConnectionInfo { url: string; authHeader?: string; cookie?: string; connected: boolean; isAdmin?: boolean; extraHeaders?: Record<string, string>; timeout?: number; impersonate?: string; adminCookie?: string; oauthEnv?: string; }

/** Resolves a same-origin PAW API path and rejects absolute or non-/api/v1 URLs. */
export function resolvePawApiUrl(pawHost: string, requestPath: string): string {
    const rawHost = (pawHost || '').trim().replace(/\/+$/, '').replace(/\/api\/.*$/i, '').replace(/\/+$/, '');
    if (!rawHost) {
        throw new Error('PAW Base URL is required.');
    }

    let base: URL;
    try {
        base = new URL(rawHost);
    } catch {
        throw new Error('PAW Base URL must be a valid absolute URL.');
    }
    if (base.protocol !== 'https:' && base.protocol !== 'http:') {
        throw new Error('PAW Base URL must use HTTP or HTTPS.');
    }

    const rawPath = (requestPath || '').trim();
    if (!rawPath) {
        throw new Error('PAW API path is required.');
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(rawPath) || rawPath.startsWith('//')) {
        throw new Error('Enter a relative PAW API path, not an absolute URL.');
    }

    const target = new URL(rawPath.startsWith('/') ? rawPath : `/${rawPath}`, `${base.origin}/`);
    if (target.origin !== base.origin) {
        throw new Error('PAW API requests must remain on the configured PAW host.');
    }
    if (!/^\/api\/v1(?:\/|$)/i.test(target.pathname)) {
        throw new Error('PAW API paths must start with /api/v1/.');
    }
    return target.toString();
}

export class TM1Service {
    private static instance: TM1Service;
    private static _proxyInterceptorInstalled = false;
    private connections: Map<string, ConnectionInfo> = new Map();
    private adminHostCache: Map<string, { servers: { Name: string, Port: number, SSL: boolean, Host?: string }[], timestamp: number }> = new Map();
    private httpsAgent = new https.Agent({ rejectUnauthorized: false });
    private oauthRenewer?: (environmentName: string) => Promise<string>;
    private oauthRetryInstalled = false;

    // IntelliSense caches
    private cubeCache: Map<string, string[]> = new Map();
    private dimensionCache: Map<string, string[]> = new Map();
    private elementCache: Map<string, Map<string, string[]>> = new Map();
    private subsetCache: Map<string, Map<string, string[]>> = new Map();
    private attributeCache: Map<string, Map<string, string[]>> = new Map();

    private constructor() { }
    public static getInstance(): TM1Service { if (!TM1Service.instance) TM1Service.instance = new TM1Service(); return TM1Service.instance; }

    // --- Integrated Login (Kerberos/NTLM) diagnostics ---------------------
    // A dedicated output channel makes it easy to analyse why an Integrated
    // Login attempt fell back to NTLM or was rejected. Nothing sensitive (no
    // passwords/tokens) is written — only hosts, SPNs, schemes and statuses.
    private static integratedLog: vscode.OutputChannel | undefined;
    private static logIntegrated(msg: string): void {
        if (!TM1Service.integratedLog) {
            TM1Service.integratedLog = vscode.window.createOutputChannel('PA-Code (Integrated Login)');
        }
        TM1Service.integratedLog.appendLine(`[${new Date().toISOString()}] ${msg}`);
    }
    /** Reveals the Integrated Login diagnostic output channel, if any. */
    public static showIntegratedLog(): void {
        TM1Service.integratedLog?.show(true);
    }

    /**
     * Registers a global axios request interceptor that selects the correct
     * network agent (direct or proxy) for every outbound request based on the
     * VS Code proxy settings and environment variables. Call once at startup.
     */
    public static installProxyInterceptor(): void {
        if (TM1Service._proxyInterceptorInstalled) return;
        TM1Service._proxyInterceptorInstalled = true;
        axios.interceptors.request.use((config) => {
            try {
                const base = (config.baseURL || '') + (config.url || '');
                if (base) {
                    const tls = (config as any).paCodeTls || ProxyHelper.getTlsPolicy(base);
                    const agent = ProxyHelper.resolveAgent(base, tls);
                    config.httpsAgent = agent;
                    config.httpAgent = agent;
                    // Our agent is authoritative — disable axios' own env proxy logic.
                    config.proxy = false;
                    // NOTE: the per-environment "Request Timeout" is intentionally NOT
                    // applied here. It is only meant for the initial login handshake of
                    // slow-to-reach environments (set explicitly in the setConnection*
                    // methods). Applying it as a floor to every request would impose a
                    // timeout on long-running operations that previously had none (e.g.
                    // saving large rules/feeders), which caused transports to fail.
                }
            } catch {
                /* never block a request because of proxy resolution */
            }
            return config;
        });
    }

    private isSslMismatchError(error: any): boolean {
        return error.code === 'EPROTO' || (error.message && error.message.includes('WRONG_VERSION_NUMBER'));
    }

    public async setConnection(instanceName: string, baseUrl: string, user: string, pass: string, namespace?: string, timeoutMs?: number): Promise<void> {
        const reqTimeout = timeoutMs && timeoutMs > 0 ? timeoutMs : 15000;
        let url = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
        if (url.toLowerCase().endsWith('/api/v1')) {
            url = url.substring(0, url.length - 7);
        }
        let authHeader = '';
        if (namespace && namespace.trim().length > 0) {
            const creds = `${user}:${pass}:${namespace}`;
            authHeader = `CAMNamespace ${Buffer.from(creds).toString('base64')}`;
        } else {
            const creds = `${user}:${pass}`;
            authHeader = `Basic ${Buffer.from(creds).toString('base64')}`;
        }
        try {
            let response;
            try {
                response = await axios.get(`${url}/api/v1/ActiveUser`, {
                    httpsAgent: this.httpsAgent, headers: { 'Authorization': authHeader, 'Accept': 'application/json' }, timeout: reqTimeout
                });
            } catch (initialError: any) {
                if (this.isSslMismatchError(initialError) && url.startsWith('https://')) {
                    url = url.replace('https://', 'http://');
                    response = await axios.get(`${url}/api/v1/ActiveUser`, {
                        headers: { 'Authorization': authHeader, 'Accept': 'application/json' }, timeout: reqTimeout
                    });
                    vscode.window.showWarningMessage(`Connected via HTTP (no SSL). Consider setting "ssl": false in your tm1-project.json to avoid this fallback.`);
                } else {
                    throw initialError;
                }
            }
            
            let cookie = '';
            if (response.headers['set-cookie']) {
                const cookies = response.headers['set-cookie'] as string[];
                const sessionCookie = cookies.find(c => c.startsWith('TM1SessionId='));
                if (sessionCookie) {
                    cookie = sessionCookie.split(';')[0];
                }
            }

            this.connections.set(instanceName, { url, authHeader, cookie, connected: true, timeout: reqTimeout });

            // Detect admin status
            try {
                const groupsResp = await axios.get(`${url}/api/v1/ActiveUser/Groups?$select=Name`, {
                    httpsAgent: this.httpsAgent,
                    headers: this.getHeaders(instanceName),
                    timeout: 10000
                });
                const groups = groupsResp.data?.value || [];
                this.connections.get(instanceName)!.isAdmin = groups.some((g: any) => g.Name === 'ADMIN');
            } catch { /* admin detection is optional */ }
        } catch (error: any) {
            this.connections.delete(instanceName);
            let debugMsg = error.message;
            if (error.response) {
                debugMsg += ` (Status ${error.response.status})`;
                const authHeaderResponse = error.response.headers?.['www-authenticate'];
                if (authHeaderResponse) {
                    debugMsg += `\nWWW-Authenticate: ${authHeaderResponse}`;
                }
                if (error.response.data) {
                    debugMsg += `\nData: ${typeof error.response.data === 'object' ? JSON.stringify(error.response.data) : error.response.data}`;
                }
                
                // Also log to console for debugging
                console.error('TM1 Connection Error Response:', error.response.data);
                console.error('TM1 Connection Headers:', error.response.headers);
            }
            throw new Error(`Connection failed: ${debugMsg}`);
        }
    }

    public async setConnectionWithCookie(instanceName: string, baseUrl: string, cookie: string, timeoutMs?: number): Promise<void> {
        const reqTimeout = timeoutMs && timeoutMs > 0 ? timeoutMs : 15000;
        let url = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
        if (url.toLowerCase().endsWith('/api/v1')) {
            url = url.substring(0, url.length - 7);
        }
        try {
            // Extract the raw passport string
            let passport = cookie;
            if (cookie.includes('CAMPassport=')) {
                passport = cookie.split('CAMPassport=')[1].split(';')[0].trim();
            }

            const authHeader = `CAMPassport ${passport}`;

            let response;
            try {
                response = await axios.get(`${url}/api/v1/ActiveUser`, {
                    httpsAgent: this.httpsAgent, headers: { 'Authorization': authHeader, 'Accept': 'application/json' }, timeout: reqTimeout
                });
            } catch (initialError: any) {
                if (this.isSslMismatchError(initialError) && url.startsWith('https://')) {
                    url = url.replace('https://', 'http://');
                    response = await axios.get(`${url}/api/v1/ActiveUser`, {
                        headers: { 'Authorization': authHeader, 'Accept': 'application/json' }, timeout: reqTimeout
                    });
                    vscode.window.showWarningMessage(`Connected via HTTP (no SSL). Consider setting "ssl": false in your tm1-project.json to avoid this fallback.`);
                } else {
                    throw initialError;
                }
            }

            let tm1Cookie = '';
            if (response.headers['set-cookie']) {
                const cookies = response.headers['set-cookie'] as string[];
                const sessionCookie = cookies.find(c => c.startsWith('TM1SessionId='));
                if (sessionCookie) {
                    tm1Cookie = sessionCookie.split(';')[0];
                }
            }

            this.connections.set(instanceName, { url, authHeader: authHeader, cookie: tm1Cookie, connected: true, timeout: reqTimeout });

            // Detect admin status
            try {
                const groupsResp = await axios.get(`${url}/api/v1/ActiveUser/Groups?$select=Name`, {
                    httpsAgent: this.httpsAgent,
                    headers: this.getHeaders(instanceName),
                    timeout: 10000
                });
                const groups = groupsResp.data?.value || [];
                this.connections.get(instanceName)!.isAdmin = groups.some((g: any) => g.Name === 'ADMIN');
            } catch { /* admin detection is optional */ }
        } catch (error: any) {
            this.connections.delete(instanceName);
            let debugMsg = error.message;
            if (error.response) {
                debugMsg += ` (Status ${error.response.status})`;
                if (error.response.data) {
                    debugMsg += `\nData: ${typeof error.response.data === 'object' ? JSON.stringify(error.response.data) : error.response.data}`;
                }
            }
            throw new Error(`SSO/Cookie connection failed: ${debugMsg}`);
        }
    }

    /**
     * Splits a login string into a Windows domain + username.
     * Accepts both `DOMAIN\user` (preferred, NetBIOS domain) and `user@domain`
     * (UPN). Returns an empty domain when none is provided.
     */
    private splitDomainUser(input: string): { domain: string; username: string } {
        const s = (input || '').trim();
        const bs = s.indexOf('\\');
        if (bs >= 0) {
            return { domain: s.substring(0, bs), username: s.substring(bs + 1) };
        }
        const at = s.lastIndexOf('@');
        if (at >= 0) {
            return { domain: s.substring(at + 1), username: s.substring(0, at) };
        }
        return { domain: '', username: s };
    }

    /** Extracts the base64 token that follows an auth scheme name in a header/message. */
    private extractSchemeToken(headerValue: string, scheme: string): string | null {
        if (!headerValue) return null;
        // A WWW-Authenticate header may list several schemes separated by commas,
        // e.g. "Negotiate abc123, NTLM". Find the part for the requested scheme.
        const parts = headerValue.split(',');
        const re = new RegExp(`^\\s*${scheme}\\b\\s*(.*)$`, 'i');
        for (const part of parts) {
            const m = re.exec(part);
            if (m) {
                const token = (m[1] || '').trim();
                return token.length > 0 ? token : '';
            }
        }
        return null;
    }

    /**
     * Resolves a host to its fully-qualified domain name for the Kerberos SPN.
     * Kerberos SPNs are registered against the FQDN, so requesting a ticket for a
     * short name (`HTTP/server`) fails with SEC_E_TARGET_UNKNOWN even when
     * `HTTP/server.domain.com` exists. If the host already contains a dot we take
     * it as-is; otherwise we resolve it (A record → reverse PTR) to the FQDN.
     */
    private async resolveSpnHost(hostname: string, log: (m: string) => void): Promise<string> {
        if (hostname.includes('.') || /^[0-9.]+$/.test(hostname) || hostname.includes(':')) {
            return hostname; // already qualified, an IPv4, or IPv6 — use as-is
        }
        try {
            const { address } = await dns.promises.lookup(hostname);
            const ptr = await dns.promises.reverse(address).catch(() => [] as string[]);
            const fqdn = ptr.find(n => n.includes('.') && n.toLowerCase().startsWith(hostname.toLowerCase()))
                || ptr.find(n => n.includes('.'));
            if (fqdn) {
                log(`  [Kerberos] resolved FQDN '${fqdn}' from short host '${hostname}' for the SPN`);
                return fqdn;
            }
            log(`  [Kerberos] could not resolve an FQDN for '${hostname}' (no PTR); using the short name`);
        } catch (e: any) {
            log(`  [Kerberos] FQDN resolution for '${hostname}' failed: ${e?.message || e}; using the short name`);
        }
        return hostname;
    }

    /**
     * Connects to a TM1 server that uses Windows Integrated Login
     * (IntegratedSecurityMode 2/3). Such a server answers with
     * `WWW-Authenticate: Negotiate` and cannot be authenticated with HTTP Basic.
     *
     * Kerberos SSO is attempted first using the current Windows/GSSAPI session —
     * no username or password is needed (like Architect). Only if Kerberos does
     * not succeed and an NTLM fallback is possible do we ask, via
     * `credentialProvider`, for Windows/AD credentials. On success the returned
     * `TM1SessionId` cookie is stored — all further requests then use the cookie.
     */
    public async setConnectionWithIntegrated(
        instanceName: string,
        baseUrl: string,
        timeoutMs?: number,
        credentialProvider?: () => Promise<{ user: string; pass: string } | undefined>
    ): Promise<void> {
        const reqTimeout = timeoutMs && timeoutMs > 0 ? timeoutMs : 15000;
        let url = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
        if (url.toLowerCase().endsWith('/api/v1')) {
            url = url.substring(0, url.length - 7);
        }
        const log = (m: string) => TM1Service.logIntegrated(m);
        log('──────────────────────────────────────────────');
        log(`Integrated Login started for '${instanceName}'`);
        log(`  endpoint: ${url}/api/v1/ActiveUser`);
        log(`  host (for Kerberos SPN "HTTP/<host>"): ${(() => { try { return new URL(url).hostname; } catch { return '?'; } })()}`);
        log(`  timeout: ${reqTimeout}ms`);
        log(`  native Kerberos module available: ${isKerberosAvailable()}`);

        // Credentials are only needed for the NTLM fallback; requested lazily.
        let creds: { user: string; pass: string } | undefined;

        // Dedicated keep-alive client with a single socket so the multi-leg NTLM
        // handshake stays on one connection (NTLM is connection-oriented). A
        // separate axios instance also bypasses the global proxy interceptor.
        const makeClient = (secure: boolean) => {
            const agent = secure
                ? new https.Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false })
                : new http.Agent({ keepAlive: true, maxSockets: 1 });
            const client = axios.create({
                httpsAgent: secure ? agent : undefined,
                httpAgent: secure ? undefined : agent,
                proxy: false,
                timeout: reqTimeout,
                // We inspect 401 responses ourselves during the handshake.
                validateStatus: () => true
            });
            return { client, agent };
        };

        const runHandshake = async (client: any, user: string, pass: string): Promise<{ response: any } | null> => {
            const target = `${url}/api/v1/ActiveUser`;
            const { domain, username } = this.splitDomainUser(user);
            log(`  [NTLM] using credentials username='${username}' domain='${domain || '(server-provided)'}'`);
            // Try the Negotiate scheme first (what mode-3 servers advertise), then
            // fall back to the NTLM scheme. We only send credentials (Type 3) once
            // per attempt to avoid needless failed logons (AD lockout risk).
            for (const scheme of ['Negotiate', 'NTLM']) {
                // --- Leg 1: Type 1 (negotiate) ---
                const type1 = createType1Message(undefined, '');
                const type1Token = type1.replace(/^NTLM\s+/i, '');
                const resp1 = await client.get(target, {
                    headers: { 'Authorization': `${scheme} ${type1Token}`, 'Accept': 'application/json' }
                });
                log(`  [NTLM] scheme='${scheme}' leg1 status=${resp1.status} www-authenticate='${String(resp1.headers['www-authenticate'] || '').slice(0, 40)}'`);
                if (resp1.status !== 401) {
                    // Some servers accept an unauthenticated first request or already
                    // established a session — treat a 2xx as success.
                    if (resp1.status >= 200 && resp1.status < 300) { log(`  [NTLM] scheme='${scheme}' accepted at leg1 (status ${resp1.status})`); return { response: resp1 }; }
                    continue;
                }
                const challenge = this.extractSchemeToken(resp1.headers['www-authenticate'] || '', scheme);
                if (!challenge) {
                    // Scheme not offered / no Type 2 token: try the next scheme
                    // without spending a credential attempt.
                    log(`  [NTLM] scheme='${scheme}' offered no challenge token — trying next scheme`);
                    continue;
                }
                // --- Leg 2: Type 3 (authenticate) on the same socket ---
                const type2 = decodeType2Message(challenge);
                const type3 = createType3Message(type2, username, pass, undefined, domain.length ? domain : undefined);
                const type3Token = type3.replace(/^NTLM\s+/i, '');
                const resp2 = await client.get(target, {
                    headers: { 'Authorization': `${scheme} ${type3Token}`, 'Accept': 'application/json' }
                });
                log(`  [NTLM] scheme='${scheme}' leg2 (Type3) status=${resp2.status}`);
                return { response: resp2 };
            }
            log(`  [NTLM] no scheme produced a usable challenge`);
            return null;
        };

        // Kerberos/SSPI SSO (matches Architect) — tried first on its own socket.
        // Uses the current Windows/GSSAPI session; no password. Returns a result
        // only on success, otherwise null so the NTLM handshake can try.
        const runKerberos = async (secure: boolean): Promise<{ response: any } | null> => {
            if (!isKerberosAvailable()) { log('  [Kerberos] skipped — native module not available'); return null; }
            const ctx = makeClient(secure);
            try {
                const rawHost = new URL(url).hostname;
                // An explicit SPN override wins (e.g. "HTTP/exact.spn.here"); it is
                // accepted in either "HTTP/host" or "HTTP@host" form.
                const spnOverride = (vscode.workspace.getConfiguration('pa-code').get<string>('integratedLogin.kerberosSpn', '') || '').trim();
                let spnService: string | undefined;
                if (spnOverride) {
                    spnService = spnOverride.replace('/', '@');
                    log(`  [Kerberos] using configured SPN override '${spnOverride}'`);
                } else {
                    const spnHost = await this.resolveSpnHost(rawHost, log);
                    spnService = `HTTP@${spnHost}`;
                }
                log(`  [Kerberos] attempting SSO with service '${spnService}' (KRB5 mechanism)`);
                const kres = await kerberosNegotiate(ctx.client, `${url}/api/v1/ActiveUser`, rawHost, spnService, log);
                log(`  [Kerberos] final HTTP status=${kres.status}`);
                if (kres.status >= 200 && kres.status < 300) { log('  [Kerberos] SUCCESS'); return { response: kres }; }
                log('  [Kerberos] did not succeed — will fall back to NTLM');
                return null;
            } catch (e: any) {
                // Let a TLS/protocol mismatch bubble up so the http fallback runs.
                if (this.isSslMismatchError(e)) throw e;
                log(`  [Kerberos] error: ${e?.message || e} — will fall back to NTLM`);
                return null;
            } finally {
                ctx.agent.destroy();
            }
        };

        const doAuth = async (secure: boolean, client: any): Promise<{ response: any } | null> => {
            const k = await runKerberos(secure);
            if (k) return k;
            // Kerberos SSO did not succeed → an NTLM fallback needs credentials.
            // Ask for them now (once), only if we haven't already.
            if (!creds) {
                if (!credentialProvider) { log('  [NTLM] Kerberos failed and no credential provider — cannot try NTLM'); return null; }
                log('  [NTLM] Kerberos SSO not available — requesting credentials for NTLM fallback');
                creds = await credentialProvider();
                if (!creds) { log('  [NTLM] no credentials provided — NTLM fallback skipped'); return null; }
            }
            return await runHandshake(client, creds.user, creds.pass);
        };

        let clientCtx = makeClient(url.startsWith('https://'));
        try {
            let result: { response: any } | null;
            try {
                result = await doAuth(url.startsWith('https://'), clientCtx.client);
            } catch (initialError: any) {
                if (this.isSslMismatchError(initialError) && url.startsWith('https://')) {
                    clientCtx.agent.destroy();
                    url = url.replace('https://', 'http://');
                    clientCtx = makeClient(false);
                    result = await doAuth(false, clientCtx.client);
                    vscode.window.showWarningMessage(`Connected via HTTP (no SSL). Consider setting "ssl": false in your tm1-project.json to avoid this fallback.`);
                } else {
                    throw initialError;
                }
            }

            if (!result) {
                const kerbHint = isKerberosAvailable()
                    ? `Kerberos SSO did not complete and the server did not accept NTLM.`
                    : `The server appears to require Kerberos (Negotiate) SSO, but the Kerberos component could not be loaded on this machine.`;
                throw new Error(`${kerbHint} Confirm the server runs IntegratedSecurityMode 2 or 3, that you are on a domain-joined session with a valid ticket, and that the TM1 host SPN (HTTP/<fqdn>) is registered.`);
            }
            const response = result.response;
            if (response.status === 401 || response.status === 403) {
                const wa = response.headers?.['www-authenticate'];
                let hint = `Windows Integrated Login was rejected (Status ${response.status}).`;
                if (wa && /negotiate/i.test(String(wa)) && !/ntlm/i.test(String(wa))) {
                    hint += ` The server only accepts Kerberos/Negotiate SSO and refused NTLM. Try the "DOMAIN\\\\user" form, or use a machine joined to the domain.`;
                } else {
                    hint += ` Check the credentials and use the "DOMAIN\\\\user" form (NetBIOS domain), e.g. "CONTOSO\\\\jdoe".`;
                }
                throw new Error(hint);
            }
            if (response.status < 200 || response.status >= 300) {
                throw new Error(`unexpected response (Status ${response.status}).`);
            }

            let cookie = '';
            if (response.headers['set-cookie']) {
                const cookies = response.headers['set-cookie'] as string[];
                const sessionCookie = cookies.find(c => c.startsWith('TM1SessionId='));
                if (sessionCookie) {
                    cookie = sessionCookie.split(';')[0];
                }
            }
            if (!cookie) {
                throw new Error(`login succeeded but the server did not return a TM1 session cookie.`);
            }

            // Store as a cookie-based connection (no Authorization header) — the
            // NTLM handshake only needs to happen once; the session cookie carries
            // the authenticated state for all further requests.
            this.connections.set(instanceName, { url, cookie, connected: true, timeout: reqTimeout });
            log(`Integrated Login SUCCEEDED for '${instanceName}'.`);

            // Detect admin status (optional).
            try {
                const groupsResp = await axios.get(`${url}/api/v1/ActiveUser/Groups?$select=Name`, {
                    httpsAgent: this.httpsAgent,
                    headers: this.getHeaders(instanceName),
                    timeout: 10000
                });
                const groups = groupsResp.data?.value || [];
                this.connections.get(instanceName)!.isAdmin = groups.some((g: any) => g.Name === 'ADMIN');
            } catch { /* admin detection is optional */ }
        } catch (error: any) {
            this.connections.delete(instanceName);
            let debugMsg = error.message;
            if (error.response) {
                debugMsg += ` (Status ${error.response.status})`;
            }
            log(`Integrated Login FAILED for '${instanceName}': ${debugMsg}`);
            log(`Tips: use the server FQDN (not short name); verify the SPN "HTTP/<fqdn>" is registered in AD (setspn -Q HTTP/<fqdn>); ensure you are on a domain-joined session with a valid ticket (klist).`);
            TM1Service.showIntegratedLog();
            throw new Error(`Integrated Login failed: ${debugMsg}`);
        } finally {
            clientCtx.agent.destroy();
        }
    }

    public disconnect(instanceName: string) { this.connections.delete(instanceName); }
    public isConnected(instanceName: string): boolean { return this.connections.has(instanceName) && this.connections.get(instanceName)!.connected; }
    public getAdminStatus(instanceName: string): boolean { return this.connections.get(instanceName)?.isAdmin || false; }

    // --- User impersonation (v11) ---
    /** The user currently impersonated on an instance, or undefined. */
    public getImpersonation(instanceName: string): string | undefined {
        return this.connections.get(instanceName)?.impersonate;
    }

    /** Extracts the TM1SessionId cookie from a response's Set-Cookie header. */
    private extractSessionCookie(response: any): string {
        const set = response?.headers?.['set-cookie'];
        if (Array.isArray(set)) {
            const c = set.find((x: string) => x.startsWith('TM1SessionId='));
            if (c) { return c.split(';')[0]; }
        }
        return '';
    }

    /**
     * Starts impersonating a user. Impersonation is bound at SESSION CREATION in
     * TM1 (not per request), so this mints a NEW session that carries the
     * TM1-Impersonate header — by re-authenticating with the connection's stored
     * credentials and deliberately dropping the current (admin) cookie. The
     * admin cookie is remembered so we can return to it. Returns the effective
     * ActiveUser name (should equal the impersonated user).
     */
    public async impersonate(instanceName: string, user: string): Promise<string> {
        const cfg = this.getConfig(instanceName);
        if (!cfg.authHeader) {
            throw new Error('This connection signed in via browser/SSO and has no re-usable credentials, so impersonation cannot open a new session. Use a Basic/native or API-key connection.');
        }
        const headers: any = { 'Accept': 'application/json', 'Authorization': cfg.authHeader, 'TM1-Impersonate': user };
        if (cfg.extraHeaders) { Object.assign(headers, cfg.extraHeaders); }
        // No Cookie header → TM1 mints a fresh session, and TM1-Impersonate makes it an impersonated one.
        const resp = await axios.get(`${cfg.url}/api/v1/ActiveUser?$select=Name`, {
            httpsAgent: this.httpsAgent, headers, timeout: cfg.timeout || 15000
        });
        const newCookie = this.extractSessionCookie(resp);
        const effective = resp.data?.Name || user;
        if (cfg.adminCookie === undefined) { cfg.adminCookie = cfg.cookie; }
        if (newCookie) { cfg.cookie = newCookie; }
        cfg.impersonate = user;
        return effective;
    }

    /** Stops impersonation and returns to the admin session (re-authenticates). */
    public async stopImpersonation(instanceName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        cfg.impersonate = undefined;
        try {
            if (cfg.authHeader) {
                const headers: any = { 'Accept': 'application/json', 'Authorization': cfg.authHeader };
                if (cfg.extraHeaders) { Object.assign(headers, cfg.extraHeaders); }
                const resp = await axios.get(`${cfg.url}/api/v1/ActiveUser`, { httpsAgent: this.httpsAgent, headers, timeout: cfg.timeout || 15000 });
                const adminCookie = this.extractSessionCookie(resp);
                if (adminCookie) { cfg.cookie = adminCookie; }
            } else if (cfg.adminCookie) {
                cfg.cookie = cfg.adminCookie;
            }
        } finally {
            cfg.adminCookie = undefined;
        }
    }

    /** Returns the effective ActiveUser name (reflects impersonation) — used to confirm it took effect. */
    public async getActiveUserName(instanceName: string): Promise<string> {
        const cfg = this.getConfig(instanceName);
        const response = await axios.get(`${cfg.url}/api/v1/ActiveUser?$select=Name`, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000
        });
        this.updateCookieFromResponse(instanceName, response);
        return response.data?.Name || '';
    }

    public async checkSession(instanceName: string): Promise<boolean> {
        const cfg = this.connections.get(instanceName);
        if (!cfg || !cfg.connected) return false;
        try {
            const response = await axios.get(`${cfg.url}/api/v1/ActiveUser`, {
                httpsAgent: this.httpsAgent,
                headers: this.getHeaders(instanceName),
                timeout: 10000
            });
            this.updateCookieFromResponse(instanceName, response);
            return true;
        } catch (error: any) {
            if (error.response && (error.response.status === 401 || error.response.status === 403)) {
                this.connections.delete(instanceName);
                return false;
            }
            return true;
        }
    }

    public getConnectedInstanceNames(): string[] {
        return Array.from(this.connections.entries())
            .filter(([_, v]) => v.connected)
            .map(([k]) => k);
    }
    private getConfig(instanceName: string): ConnectionInfo {
        const cfg = this.connections.get(instanceName);
        if (!cfg) throw new Error(`Instance '${instanceName}' is not connected!`);
        return cfg;
    }

    private getHeaders(instanceName: string): any {
        const cfg = this.getConfig(instanceName);
        const headers: any = {
            'Accept': 'application/json;charset=utf-8'
        };
        if (cfg.authHeader && !cfg.impersonate) {
            headers['Authorization'] = cfg.authHeader;
        }
        if (cfg.cookie) {
            headers['Cookie'] = cfg.cookie;
        }
        if (cfg.extraHeaders) {
            Object.assign(headers, cfg.extraHeaders);
        }
        // User impersonation (v11): the impersonated session cookie drives the
        // identity; we also keep the header (matches tm1py) and drop the admin
        // Authorization above so the admin identity can't take over.
        if (cfg.impersonate) {
            headers['TM1-Impersonate'] = cfg.impersonate;
        }
        // Debug logging for development
        // console.log(`[TM1Service] Headers for ${instanceName}:`, { ...headers, Authorization: headers.Authorization ? '***' : 'missing' });
        return headers;
    }

    private updateCookieFromResponse(instanceName: string, response: any) {
        if (response.headers && response.headers['set-cookie']) {
            const cookies = response.headers['set-cookie'] as string[];
            const sessionCookie = cookies.find(c => c.startsWith('TM1SessionId='));
            if (sessionCookie) {
                const cfg = this.connections.get(instanceName);
                if (cfg) {
                    cfg.cookie = sessionCookie.split(';')[0];
                }
            }
        }
    }

    private handleError(instanceName: string, action: string, error: any) {
        console.error(`[TM1 API Error] Action: ${action} for instance: ${instanceName}`);
        if (error.response) {
            console.error(`[TM1 API Error] Status: ${error.response.status}`);
            console.error(`[TM1 API Error] Body:`, error.response.data);
        } else {
            console.error(`[TM1 API Error] Message: ${error.message}`);
        }
    }

    public async getServersFromAdminHost(host: string, port: number, ssl: boolean): Promise<{ Name: string, Port: number, SSL: boolean, Host?: string }[]> {
        const cacheKey = `${host}:${port}`;
        const cached = this.adminHostCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp < 60000)) {
            return cached.servers;
        }

        const protocol = ssl ? 'https' : 'http';
        const url = `${protocol}://${host}:${port}`;
        const response = await axios.get(`${url}/api/v1/Servers`, {
            httpsAgent: this.httpsAgent,
            headers: { 'Accept': 'application/json;charset=utf-8', 'User-Agent': 'PACode/1.5.0' },
            timeout: 10000
        });
        const servers = (response.data.value || []).map((s: any) => ({
            Name: s.Name,
            Port: s.HTTPPortNumber,
            SSL: s.UsingSSL,
            // Keep the host each database registered with so we can connect to the
            // database's own machine, not the Admin Server's (they can differ when
            // several Admin Servers share databases on other hosts). Issue #6.
            Host: TM1Service._registeredHost(s)
        })).sort((a: any, b: any) => a.Name.localeCompare(b.Name));

        this.adminHostCache.set(cacheKey, { servers, timestamp: Date.now() });
        return servers;
    }

    // Pick a usable registered host from a /api/v1/Servers entry, ignoring
    // wildcard bind addresses that aren't connectable.
    private static _registeredHost(s: any): string | undefined {
        const cand = [s.IPAddress, s.Host, s.IPv6Address].find(
            (h: any) => typeof h === 'string' && h.trim() && !/^(0\.0\.0\.0|::|::0|0:0:0:0:0:0:0:0)$/.test(h.trim())
        );
        return cand ? String(cand).trim() : undefined;
    }

    public async getCamInfo(baseUrl: string): Promise<{ isCam: boolean, camUrl?: string }> {
        let url = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
        if (url.toLowerCase().endsWith('/api/v1')) {
            url = url.substring(0, url.length - 7);
        }
        try {
            const response = await axios.get(`${url}/api/v1/Configuration`, { 
                httpsAgent: this.httpsAgent, 
                timeout: 10000,
                validateStatus: (status) => status === 401 || status === 200
            });
            
            if (response.status === 200) return { isCam: false };

            const authHeader = response.headers['www-authenticate'] || '';
            const isCam = authHeader.includes('CAM');
            let camUrl: string | undefined;

            if (isCam) {
                // Try to extract from header
                const match = authHeader.match(/loginUrl="([^"]+)"/);
                if (match) {
                    camUrl = match[1];
                } else {
                    // Fallback: If it's a PA server, the dispatcher is often /ibmcognos/bi/v1/disp
                    // We can try to guess based on the host
                    const hostUrl = new URL(url);
                    camUrl = `${hostUrl.protocol}//${hostUrl.host}/ibmcognos/bi/v1/disp`;
                }
            }

            return { isCam, camUrl };
        } catch (error: any) {
            return { isCam: false };
        }
    }

    /** Turns a low-level network error into a short, user-friendly explanation. */
    private describeNetError(e: any): string {
        if (e.response) return `HTTP ${e.response.status}`;
        if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') return 'host not found (check the host name)';
        if (e.code === 'ECONNREFUSED') return 'connection refused (check the port / that the server is running)';
        if (e.code === 'ETIMEDOUT' || e.code === 'ECONNABORTED') return 'timeout (check host/port/firewall)';
        if (this.isSslMismatchError(e)) return 'TLS/SSL mismatch (try toggling the SSL option)';
        return e.message || String(e);
    }

    /**
     * Validates connection parameters WITHOUT persisting anything. Picks the
     * right probe per connection type / auth method:
     *  - Admin Server  -> GET /api/v1/Servers (lists instances)
     *  - Single Instance -> GET <host:port>/api/v1/Configuration (reachability)
     *  - Cloud / v12   -> GET <restUrl>/api/v1/Configuration (reachability)
     *  - OAuth         -> GET <paw>/api/v1/tm1/Servers (expects 401 = reachable)
     * A 200/401/403 means the endpoint is reachable and the parameters are
     * structurally correct; credentials are verified later on actual connect.
     */
    public async testConnection(opts: {
        connectionType?: string;
        authMethod?: string;
        host?: string; port?: number; ssl?: boolean;
        restUrl?: string;
        oauthPawUrl?: string;
        timeoutMs?: number;
        pawIgnoreCertificateErrors?: boolean;
        pawCaCertificatePath?: string;
    }): Promise<{ ok: boolean; message: string }> {
        const reachable = (s: number) => s === 200 || s === 401 || s === 403;
        const reqTimeout = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 10000;

        // PAW REST always uses the PAW OAuth gateway, even if a malformed legacy
        // configuration is missing its authMethod field.
        if (opts.connectionType === 'pawRest' || opts.authMethod === 'OAuth') {
            const paw = this.normalizePawHost(opts.oauthPawUrl || '');
            if (!paw) return { ok: false, message: 'PAW Base URL is required for OAuth.' };
            try {
                const request = {
                    url: `${paw}/api/v1/tm1/Servers`,
                    method: 'GET' as const,
                    timeout: reqTimeout,
                    headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': 'application/json' },
                    validateStatus: (s: number) => reachable(s)
                };
                const resp = opts.connectionType === 'pawRest'
                    ? await pawRequest(opts, request)
                    : await axios.request({ ...request, httpsAgent: this.httpsAgent });
                return { ok: true, message: `PAW endpoint reachable (HTTP ${resp.status}). The OAuth sign-in will complete the connection.` };
            } catch (e: any) {
                return { ok: false, message: `PAW endpoint not reachable: ${this.describeNetError(e)}` };
            }
        }

        // Admin Server: list the instances it serves.
        if (opts.connectionType === 'onPremise') {
            if (!opts.host || !opts.port) return { ok: false, message: 'Admin Host and Port are required.' };
            try {
                const servers = await this.getServersFromAdminHost(opts.host, opts.port, !!opts.ssl);
                const names = servers.map(s => s.Name).slice(0, 8).join(', ');
                const more = servers.length > 8 ? ', …' : '';
                return { ok: true, message: `Admin Server reachable — ${servers.length} instance(s)${names ? `: ${names}${more}` : ''}.` };
            } catch (e: any) {
                return { ok: false, message: `Admin Server not reachable: ${this.describeNetError(e)}` };
            }
        }

        // Single Instance / Cloud / v12 Tenant: reachability probe on /Configuration.
        let base = '';
        if (opts.connectionType === 'singleInstance') {
            if (!opts.host || !opts.port) return { ok: false, message: 'Host and Port are required.' };
            base = `${opts.ssl ? 'https' : 'http'}://${opts.host}:${opts.port}`;
        } else {
            let r = (opts.restUrl || '').trim();
            if (!r) return { ok: false, message: 'Base REST API URL is required for this connection type.' };
            r = r.replace(/\/+$/, '');
            if (/\/api\/v1$/i.test(r)) r = r.replace(/\/api\/v1$/i, '');
            base = r;
        }
        try {
            const resp = await axios.get(`${base}/api/v1/Configuration`, {
                httpsAgent: this.httpsAgent, timeout: reqTimeout,
                headers: { 'Accept': 'application/json' },
                validateStatus: (s) => reachable(s)
            });
            let sec = '';
            if (resp.status === 200) {
                sec = '';
            } else {
                const wa = String(resp.headers['www-authenticate'] || '');
                if (/CAM/i.test(wa)) sec = ' — security: CAM/SSO';
                else if (/Bearer/i.test(wa)) sec = ' — security: token/OAuth';
                else if (/Basic/i.test(wa)) sec = ' — security: native/Basic';
            }
            return { ok: true, message: `TM1 endpoint reachable (HTTP ${resp.status})${sec}. Credentials are verified on connect.` };
        } catch (e: any) {
            return { ok: false, message: `TM1 endpoint not reachable: ${this.describeNetError(e)}` };
        }
    }

    // --- PROCESSES ---
    public async getProcesses(instanceName: string, type: 'all' | 'normal' | 'control' = 'normal'): Promise<TM1Object[]> {
        const cfg = this.getConfig(instanceName);
        let filterStr = '';
        if (type === 'normal') filterStr = "&$filter=not startswith(Name,'}')";
        else if (type === 'control') filterStr = "&$filter=startswith(Name,'}')";

        try {
            const response = await axios.get(`${cfg.url}/api/v1/Processes?$select=Name${filterStr}`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            this.updateCookieFromResponse(instanceName, response);
            if (!response.data || !response.data.value) {
                const responseStr = typeof response.data === 'string' ? response.data.substring(0, 200) : JSON.stringify(response.data);
                console.error(`[TM1 API Error] Unexpected response format for getProcesses for ${instanceName}:`, response.data);
                throw new Error(`Unexpected response from server: ${responseStr}...`);
            }
            return (response.data.value as TM1Object[]).sort((a, b) => a.Name.localeCompare(b.Name));
        } catch (error: any) {
            console.error(`[TM1 API Error] getProcesses failed for ${instanceName}:`, error.message);
            if (error.response) {
                console.error(`[TM1 API Error] Status: ${error.response.status}`);
                console.error(`[TM1 API Error] Data:`, error.response.data);
            }
            this.handleError(instanceName, 'getProcesses', error);
            throw new Error(`getProcesses failed: ${error.response?.status} - ${error.message}`);
        }
    }

    public async getProcessCode(instanceName: string, processName: string): Promise<TM1ProcessContent> {
        const cfg = this.getConfig(instanceName);
        const encodedName = encodeURIComponent(processName).replace(/'/g, "''");
        const response = await axios.get(`${cfg.url}/api/v1/Processes('${encodedName}')?$select=PrologProcedure,MetadataProcedure,DataProcedure,EpilogProcedure,Parameters,DataSource,Variables,VariablesUIData,HasSecurityAccess`, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
        });
        const data = response.data;
        return {
            Prolog: data.PrologProcedure || '', Metadata: data.MetadataProcedure || '', Data: data.DataProcedure || '', Epilog: data.EpilogProcedure || '',
            PropertiesJSON: TM1Service.processPropertiesJSON(data)
        };
    }

    /** Variables in datasource column order: TM1 returns them unsorted, but Position and VariablesUIData follow the columns. */
    private static sortVariables(vars: any): any[] {
        if (!Array.isArray(vars)) return [];
        return vars.map((v, i) => ({ v, i }))
            .sort((a, b) => (Number(a.v?.Position) || Infinity) - (Number(b.v?.Position) || Infinity) || a.i - b.i)
            .map(x => x.v);
    }

    private static processPropertiesJSON(data: any): string {
        return JSON.stringify({
            Parameters: data.Parameters || [],
            DataSource: data.DataSource || {},
            Variables: TM1Service.sortVariables(data.Variables),
            VariablesUIData: data.VariablesUIData || [],
            HasSecurityAccess: data.HasSecurityAccess || false
        }, null, 2);
    }

    // Bulk fetch of every process' code (single request) for lineage analysis.
    public async getAllProcessCode(instanceName: string): Promise<{ Name: string; code: string }[]> {
        const cfg = this.getConfig(instanceName);
        const res = await axios.get(
            `${cfg.url}/api/v1/Processes?$select=Name,PrologProcedure,MetadataProcedure,DataProcedure,EpilogProcedure&$top=5000`,
            { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000 }
        );
        return (res.data.value || []).map((p: any) => ({
            Name: p.Name,
            code: [p.PrologProcedure, p.MetadataProcedure, p.DataProcedure, p.EpilogProcedure].map((x: any) => x || '').join('\n')
        }));
    }

    // Bulk fetch of every cube's rule text for lineage analysis. Uses the proven
    // per-cube Rules endpoint (bulk $expand of Rules text is rejected by some TM1
    // versions with 400), with bounded concurrency for responsiveness.
    public async getAllCubeRules(instanceName: string): Promise<{ Name: string; rules: string }[]> {
        const cubes = await this.getCubes(instanceName, 'all');
        const out: { Name: string; rules: string }[] = [];
        let idx = 0;
        const worker = async () => {
            while (idx < cubes.length) {
                const name = cubes[idx++].Name;
                try { out.push({ Name: name, rules: await this.getRuleContent(instanceName, name) }); }
                catch { out.push({ Name: name, rules: '' }); }
            }
        };
        const conc = Math.min(8, cubes.length);
        await Promise.all(Array.from({ length: conc }, () => worker()));
        return out;
    }

    public async getProcessParameters(instanceName: string, processName: string): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        const encodedName = encodeURIComponent(processName).replace(/'/g, "''");
        try {
            const response = await axios.get(`${cfg.url}/api/v1/Processes('${encodedName}')?$select=Parameters`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            return response.data.Parameters || [];
        } catch (error: any) {
            console.error(`Error fetching parameters for ${processName}:`, error.message);
            throw new Error(`Failed to fetch parameters: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getAllProcessesDetails(instanceName: string, type: 'all' | 'normal' | 'control' = 'normal'): Promise<{ Name: string, Content: TM1ProcessContent }[]> {
        const cfg = this.getConfig(instanceName);
        let filterStr = '';
        if (type === 'normal') filterStr = "&$filter=not startswith(Name,'}')";
        else if (type === 'control') filterStr = "&$filter=startswith(Name,'}')";

        const response = await axios.get(`${cfg.url}/api/v1/Processes?$select=Name,PrologProcedure,MetadataProcedure,DataProcedure,EpilogProcedure,Parameters,DataSource,Variables,VariablesUIData,HasSecurityAccess${filterStr}`, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
        });
        return response.data.value.map((item: any) => ({
            Name: item.Name,
            Content: {
                Prolog: item.PrologProcedure || '', Metadata: item.MetadataProcedure || '', Data: item.DataProcedure || '', Epilog: item.EpilogProcedure || '',
                PropertiesJSON: TM1Service.processPropertiesJSON(item)
            }
        }));
    }

    // Normalise a process' properties before saving. Fixes two things that make
    // TM1 reject the PATCH or PAW misbehave:
    //  - ASCII datasources written with generic property names by older builds
    //    are remapped to the ascii*-prefixed names TM1 requires.
    //  - Variables are emitted with only the valid ProcessVariable properties
    //    (Name, Type, Position, StartByte, EndByte), renumbered and de-duplicated,
    //    so a hand-added variable saves and shows in PAW.
    //  - VariablesUIData (PAW's per-column "Contents" settings, one entry per
    //    variable in column order) is realigned, otherwise PAW shows stale variables.
    private normalizeProcessProperties(properties: any, server?: { Variables?: any[]; VariablesUIData?: string[] }, exactUIData = false): any {
        if (!properties || typeof properties !== 'object') return properties;
        let result = properties;

        const ds = result.DataSource;
        if (ds && typeof ds === 'object' && (ds.Type === 'ASCII' || ds.Type === 'CHARACTERDELIMITED')) {
            const fixed: any = { ...ds };
            const remap: Record<string, string> = {
                dataSourceHeaderLines: 'asciiHeaderRecords',
                dataSourceColumnDelimiter: 'asciiDelimiterChar',
                dataSourceQuoteCharacter: 'asciiQuoteCharacter',
                dataSourceDecimalSeparator: 'asciiDecimalSeparator'
            };
            for (const bad of Object.keys(remap)) {
                if (fixed[bad] !== undefined) {
                    if (fixed[remap[bad]] === undefined) fixed[remap[bad]] = fixed[bad];
                    delete fixed[bad];
                }
            }
            result = { ...result, DataSource: fixed };
        } else if (ds && typeof ds === 'object' && ds.Type === 'ODBC') {
            const dsn = ds.dataSourceNameForServer ?? ds.DatasourceNameForServer ?? '';
            result = {
                ...result,
                DataSource: {
                    Type: 'ODBC',
                    dataSourceNameForClient: ds.dataSourceNameForClient ?? ds.DatasourceNameForClient ?? dsn,
                    dataSourceNameForServer: dsn,
                    password: ds.password ?? ds.Password ?? ds.dataSourcePassword ?? ds.DatasourcePassword ?? '',
                    query: ds.query ?? ds.Query ?? ds.dataSourceQuery ?? ds.DatasourceQuery ?? '',
                    userName: ds.userName ?? ds.UserName ?? ds.dataSourceUserName ?? ds.DatasourceUserName ?? '',
                    ...(typeof ds.usesUnicode === 'boolean' ? { usesUnicode: ds.usesUnicode } : {})
                }
            };
        }

        if (Array.isArray(result.Parameters)) {
            // TM1 derives the parameter type from the JSON type of Value and ignores Type,
            // so a Numeric parameter must carry a number (and a String one a string).
            result = {
                ...result,
                Parameters: result.Parameters.map((p: any) => {
                    if (!p || typeof p !== 'object') return p;
                    const t = String(p.Type ?? '').trim().toLowerCase();
                    const numeric = t === 'numeric' || t === 'n' || t === '1' || (p.Type === undefined && typeof p.Value === 'number');
                    if (numeric) {
                        const n = typeof p.Value === 'number' ? p.Value : parseFloat(String(p.Value ?? '').replace(',', '.'));
                        return { ...p, Type: 'Numeric', Value: Number.isFinite(n) ? n : 0 };
                    }
                    return { ...p, Type: 'String', Value: p.Value == null ? '' : String(p.Value) };
                })
            };
        }

        if (Array.isArray(result.Variables)) {
            const seen = new Set<string>();
            const cleaned: any[] = [];
            for (const v of TM1Service.sortVariables(result.Variables)) {
                if (!v || typeof v !== 'object' || v.Name == null || v.Name === '') continue;
                const key = String(v.Name).toLowerCase();
                if (seen.has(key)) continue; // dedupe by name
                seen.add(key);
                const t = String(v.Type ?? '').toLowerCase();
                const type = (t === 'n' || t === 'numeric') ? 'Numeric' : 'String';
                cleaned.push({
                    Name: String(v.Name),
                    Type: type,
                    Position: cleaned.length + 1,
                    StartByte: Number.isFinite(v.StartByte) ? v.StartByte : 0,
                    EndByte: Number.isFinite(v.EndByte) ? v.EndByte : 0
                });
            }
            result = { ...result, Variables: cleaned };
            const uiData = TM1Service.alignVariablesUIData(cleaned, result.VariablesUIData, server, exactUIData);
            if (uiData) result = { ...result, VariablesUIData: uiData };
            else delete result.VariablesUIData;
        } else if (result.VariablesUIData !== undefined && !Array.isArray(result.VariablesUIData)) {
            result = { ...result };
            delete result.VariablesUIData;
        }
        return result;
    }

    /**
     * Builds VariablesUIData for the given variables. Entries with VarName= (formula
     * variables) or IgnoredInputVarName= (ignored columns) are kept in place; the
     * remaining "data" entries map 1:1 to the variables in column order.
     */
    private static alignVariablesUIData(vars: any[], base: any, server?: { Variables?: any[]; VariablesUIData?: string[] }, exact = false): string[] | undefined {
        const isData = (e: string) => !/(^|\f)(VarName|IgnoredInputVarName)=/.test(e);
        const code = (v: any) => (v.Type === 'Numeric' ? 33 : 32);
        const withType = (e: string, v: any) => /(^|\f)VarType=\d+/.test(e)
            ? e.replace(/(^|\f)VarType=\d+/, `$1VarType=${code(v)}`)
            : `VarType=${code(v)}\f${e}`;
        const fresh = (v: any) => `VarType=${code(v)}\fColType=827\f`;

        const serverUI = Array.isArray(server?.VariablesUIData) ? server!.VariablesUIData!.map(String) : undefined;
        const serverVars = server?.Variables ? TM1Service.sortVariables(server.Variables) : undefined;
        const baseIn: string[] | undefined = Array.isArray(base) ? base.map(String) : undefined;
        const dataCount = (ui: string[]) => ui.filter(isData).length;

        // Pick the UI data that matches a known variable list:
        //  - exact (deployment): the JSON's own UI data already follows `vars`;
        //  - otherwise the JSON's UI data if it still describes the server's variables,
        //    else the server's (the local copy can be stale after an earlier save).
        let source: string[] | undefined;
        let alignedTo: any[] | undefined;
        if (exact && baseIn && dataCount(baseIn) === vars.length) {
            source = baseIn; alignedTo = vars;
        } else if (serverVars && baseIn && dataCount(baseIn) === serverVars.length) {
            source = baseIn; alignedTo = serverVars;
        } else if (serverVars && serverUI && dataCount(serverUI) === serverVars.length) {
            source = serverUI; alignedTo = serverVars;
        } else if (baseIn && dataCount(baseIn) === vars.length) {
            source = baseIn; alignedTo = vars;
        } else {
            source = baseIn ?? serverUI;
        }
        // Processes without UI data (common for "None" datasources) work in PAW as-is.
        if (!source || source.length === 0) return undefined;
        const srcData = source.filter(isData);

        let entries: string[];
        if (alignedTo && alignedTo !== vars) {
            const byName = new Map<string, string>();
            alignedTo.forEach((sv: any, i: number) => byName.set(String(sv.Name).toLowerCase(), srcData[i]));
            const newNames = new Set(vars.map(v => String(v.Name).toLowerCase()));
            entries = vars.map((v, i) => {
                const hit = byName.get(String(v.Name).toLowerCase());
                if (hit !== undefined) return withType(hit, v);
                // Renamed in place: the old name at this column is gone, so keep its settings.
                const old = alignedTo![i];
                if (old && !newNames.has(String(old.Name).toLowerCase()) && srcData[i] !== undefined) return withType(srcData[i], v);
                return fresh(v);
            });
        } else {
            entries = vars.map((v, i) => (alignedTo && srcData[i] !== undefined ? withType(srcData[i], v) : fresh(v)));
        }
        const baseUI = source;

        const out: string[] = [];
        let next = 0;
        let lastDataPos = -1;
        for (const e of baseUI) {
            if (isData(e)) {
                if (next < entries.length) { out.push(entries[next++]); lastDataPos = out.length - 1; }
            } else {
                out.push(e);
            }
        }
        if (next < entries.length) {
            const firstFormula = out.findIndex((e, i) => i > lastDataPos && /(^|\f)VarName=/.test(e));
            const insertAt = firstFormula >= 0 ? firstFormula : out.length;
            out.splice(insertAt, 0, ...entries.slice(next));
        }
        return out;
    }

    /** @param opts.exactVariablesUIData the JSON's VariablesUIData already matches its Variables (e.g. copied from another server). */
    public async updateProcessCode(instanceName: string, processName: string, code: any, opts?: { exactVariablesUIData?: boolean }): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const encodedName = encodeURIComponent(processName).replace(/'/g, "''");
        let properties: any = {};
        try { if (code.PropertiesJSON) properties = JSON.parse(code.PropertiesJSON); } catch (e) { throw new Error("JSON Syntax Error"); }
        let server: { Variables?: any[]; VariablesUIData?: string[] } | undefined;
        if (properties && Array.isArray(properties.Variables)) {
            try {
                const cur = await axios.get(`${cfg.url}/api/v1/Processes('${encodedName}')?$select=Variables,VariablesUIData`, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
                });
                server = { Variables: cur.data.Variables || [], VariablesUIData: cur.data.VariablesUIData || [] };
            } catch { /* new process or older server: align without server state */ }
        }
        properties = this.normalizeProcessProperties(properties, server, !!opts?.exactVariablesUIData);

        try {
            await axios.patch(`${cfg.url}/api/v1/Processes('${encodedName}')`, {
                PrologProcedure: code.Prolog, MetadataProcedure: code.Metadata, DataProcedure: code.Data, EpilogProcedure: code.Epilog, ...properties
            }, { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName) });
        } catch (error: any) {
            if (error.response && error.response.status === 404) {
                throw new Error("PROCESS_NOT_FOUND");
            }
            throw new Error(`Update failed: ${error.response?.data?.error?.message || error.message}`);
        }

        const cRes = await axios.post(`${cfg.url}/api/v1/Processes('${encodedName}')/tm1.Compile`, {}, { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName) });
        const errors = cRes.data.value as ProcessSyntaxError[];
        if (errors && errors.length > 0) {
            const err: any = new Error(`Syntax Error:\n${errors.map(e => `[${e.Procedure}] Line ${e.LineNumber}: ${e.Message}`).join('\n')}`);
            err.syntaxErrors = errors;
            throw err;
        }
    }

    public async createProcess(instanceName: string, processName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const url = `${cfg.url}/api/v1/Processes`;
        const payload = {
            Name: processName,
            HasSecurityAccess: false,
            PrologProcedure: "",
            MetadataProcedure: "",
            DataProcedure: "",
            EpilogProcedure: ""
        };

        try {
            await axios.post(url, payload, {
                httpsAgent: this.httpsAgent,
                headers: { ...this.getHeaders(instanceName), 'Content-Type': 'application/json' }
            });
        } catch (error: any) {
            console.error(`Error creating process ${processName}:`, error.message);
            const tm1Error = error.response?.data?.error?.message || error.message;
            throw new Error(`Create Process failed: ${tm1Error}`);
        }
    }

    public async executeProcess(instanceName: string, processName: string, parameters: any[] = [], signal?: AbortSignal): Promise<any> {
        const cfg = this.getConfig(instanceName);
        const encodedName = encodeURIComponent(processName).replace(/'/g, "''");
        try {
            const response = await axios.post(`${cfg.url}/api/v1/Processes('${encodedName}')/tm1.ExecuteWithReturn?$expand=ErrorLogFile`, {
                "Parameters": parameters
            }, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName),
                ...(signal ? { signal } : {})
            });
            return response.data;
        } catch (error: any) {
            if (error.code === 'ERR_CANCELED' || error.name === 'CanceledError') {
                throw new Error("PROCESS_CANCELLED");
            }
            console.error(`Error executing process ${processName}:`, error.message);
            throw new Error(`Execution failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async cancelProcessExecution(instanceName: string, processName: string): Promise<boolean> {
        const cfg = this.getConfig(instanceName);
        try {
            const threadsResponse = await axios.get(`${cfg.url}/api/v1/Threads`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            const threads = threadsResponse.data.value || [];
            const thread = threads.find((t: any) =>
                t.Function && t.Function.includes(processName) &&
                (t.Function.includes('ExecuteWithReturn') || t.Function.includes('Execute'))
            );
            if (thread) {
                await axios.post(`${cfg.url}/api/v1/Threads('${thread.ID}')/tm1.CancelOperation`, {}, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
                });
                return true;
            }
            return false;
        } catch (error: any) {
            console.error(`Error cancelling process ${processName}:`, error.message);
            throw new Error(`Cancel failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getThreads(instanceName: string): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(`${cfg.url}/api/v1/Threads`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            return response.data.value || [];
        } catch (error: any) {
            throw new Error(`Failed to get threads: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async cancelThread(instanceName: string, threadId: string | number): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            await axios.post(`${cfg.url}/api/v1/Threads('${threadId}')/tm1.CancelOperation`, {}, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
        } catch (error: any) {
            throw new Error(`Failed to cancel thread ${threadId}: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /** ID of the caller's own session, used to avoid closing our own connection. */
    public async getActiveSessionId(instanceName: string): Promise<string | number | undefined> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(`${cfg.url}/api/v1/ActiveSession?$select=ID`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            return response.data?.ID;
        } catch {
            return undefined;
        }
    }

    /**
     * Disconnects the user session that owns a given thread (TM1 "disconnect",
     * i.e. closing the whole session) rather than just cancelling its current
     * operation ("kill"). Refuses to close the caller's own session.
     */
    public async disconnectThreadSession(instanceName: string, threadId: string | number): Promise<{ session: string | number; user?: string }> {
        const cfg = this.getConfig(instanceName);
        let sessions: any[];
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Sessions?$select=ID&$expand=Threads($select=ID),User($select=Name)`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName) }
            );
            sessions = response.data?.value || [];
        } catch (error: any) {
            throw new Error(`Failed to look up sessions: ${error.response?.data?.error?.message || error.message}`);
        }
        const session = sessions.find(s => (s.Threads || []).some((t: any) => String(t.ID) === String(threadId)));
        if (!session) throw new Error(`No session found for thread ${threadId} (it may have already finished).`);

        const activeId = await this.getActiveSessionId(instanceName);
        if (activeId !== undefined && String(activeId) === String(session.ID)) {
            throw new Error('This thread belongs to your own PA-Code session — disconnecting it would drop your connection.');
        }
        try {
            await axios.post(`${cfg.url}/api/v1/Sessions('${session.ID}')/tm1.Close`, {}, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
        } catch (error: any) {
            throw new Error(`Failed to disconnect session ${session.ID}: ${error.response?.data?.error?.message || error.message}`);
        }
        return { session: session.ID, user: session.User?.Name };
    }

    public async getErrorLog(instanceName: string, logFileName: string): Promise<string> {
        const cfg = this.getConfig(instanceName);
        const encodedName = encodeURIComponent(logFileName).replace(/'/g, "''");
        // Raw text: v12 logs are JSON Lines, and a one-line log would otherwise be auto-parsed into an object.
        const textOpts = {
            httpsAgent: this.httpsAgent, headers: { ...this.getHeaders(instanceName), 'Accept': '*/*' },
            responseType: 'text' as const, transformResponse: (d: any) => d
        };
        try {
            // First try ErrorLogFiles endpoint (standard for TM1 11/12)
            try {
                // In some versions it is /$value, in others /Content
                const response = await axios.get(`${cfg.url}/api/v1/ErrorLogFiles('${encodedName}')/$value`, textOpts);
                return response.data;
            } catch (e) {
                // Fallback to Content property just in case
                const response = await axios.get(`${cfg.url}/api/v1/ErrorLogFiles('${encodedName}')/Content`, textOpts);
                return response.data;
            }
        } catch (error: any) {
            console.error(`Error fetching log ${logFileName}:`, error.message);
            throw new Error(`Could not load log file: ${logFileName}`);
        }
    }

    public async getLatestErrorLog(instanceName: string, processName: string): Promise<{ filename: string, content: string } | null> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(`${cfg.url}/api/v1/ErrorLogFiles`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });

            const logs = response.data.value || [];
            if (logs.length === 0) return null;

            const cleanProcessName = processName.replace(/ /g, '');
            const processLogs = logs.filter((l: any) => {
                const name = l.Filename || l.Name || "";
                return name.includes(processName) || name.replace(/ /g, '').includes(cleanProcessName);
            });

            if (processLogs.length === 0) return null;

            processLogs.sort((a: any, b: any) => {
                const dateA = new Date(a.LastModified || 0).getTime();
                const dateB = new Date(b.LastModified || 0).getTime();
                return dateB - dateA; // descending
            });

            const latestLogName = processLogs[0].Filename || processLogs[0].Name;
            const content = await this.getErrorLog(instanceName, latestLogName);
            return { filename: latestLogName, content };

        } catch (e: any) {
            console.error(`Error searching for latest log for ${processName}:`, e.message);
            throw new Error(`Fallback TM1 ErrorLogFiles API failed: ${e.response?.status} ${e.response?.data?.error?.message || e.message}`);
        }
    }

    // --- MESSAGE LOG ---
    /** Returns the server's ProductVersion (e.g. "12.6.6"), or '' if it can't be read. */
    public async getProductVersion(instanceName: string): Promise<string> {
        const cfg = this.getConfig(instanceName);
        const headers = { ...this.getHeaders(instanceName), 'Accept': '*/*' };
        try {
            const response = await axios.get(`${cfg.url}/api/v1/Configuration/ProductVersion/$value`, {
                httpsAgent: this.httpsAgent, headers, responseType: 'text', transformResponse: (d: any) => d, timeout: 15000
            });
            const v = String(response.data ?? '').trim();
            if (v) return v;
        } catch { /* try the JSON form below */ }
        try {
            const response = await axios.get(`${cfg.url}/api/v1/Configuration/ProductVersion`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000
            });
            return String(response.data?.value ?? '').trim();
        } catch {
            return '';
        }
    }

    private v12Cache = new Map<string, { url: string; v12: boolean }>();

    /** True for TM1 v12 / PA as a Service, where the database message log is not exposed via REST. */
    public async isV12(instanceName: string): Promise<boolean> {
        const cfg = this.getConfig(instanceName);
        const cached = this.v12Cache.get(instanceName);
        if (cached && cached.url === cfg.url) return cached.v12;
        // PAaaS / v12 tenant REST URLs look like https://<host>/api/<tenant>/v0/tm1/<database>
        if (/\/v0\/tm1\//i.test(cfg.url)) {
            this.v12Cache.set(instanceName, { url: cfg.url, v12: true });
            return true;
        }
        const version = await this.getProductVersion(instanceName);
        if (!version) return false;
        const v12 = parseInt(version, 10) >= 12;
        this.v12Cache.set(instanceName, { url: cfg.url, v12 });
        return v12;
    }

    private processLogCache = new Map<string, any[]>();

    /** Maps one v12 process log (JSON Lines: id, level, timestamp, name, message) to message-log entries. */
    private parseProcessLogFile(fileName: string, fileTs: string, text: string): any[] {
        const out: any[] = [];
        for (const raw of String(text ?? '').split(/\r?\n/)) {
            const line = raw.trim();
            if (!line) continue;
            let j: any;
            try { j = JSON.parse(line); } catch { j = undefined; }
            if (j && typeof j === 'object') {
                let level = String(j.level ?? j.Level ?? 'INFO').toUpperCase();
                if (level === 'WARN') level = 'WARNING';
                out.push({
                    TimeStamp: j.timestamp ?? j.TimeStamp ?? fileTs,
                    Level: level,
                    Logger: j.name ? `TM1.Process: ${j.name}` : 'TM1.Process',
                    Thread: j.id ?? '',
                    Message: String(j.message ?? j.Message ?? line),
                    File: fileName
                });
            } else {
                out.push({ TimeStamp: fileTs, Level: /error/i.test(line) ? 'ERROR' : 'INFO', Logger: 'TM1.Process', Thread: '', Message: line, File: fileName });
            }
        }
        return out;
    }

    /**
     * TM1 v12 has no database message log via REST (MessageLogEntries stays empty).
     * Each process run writes its own log file to ErrorLogFiles instead, so the
     * message log is rebuilt from those files, newest first, capped at `top`.
     */
    private async getV12ProcessLogEntries(instanceName: string, opts: { since?: string; after?: string; before?: string; top?: number }): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        const response = await axios.get(`${cfg.url}/api/v1/ErrorLogFiles`, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000
        });
        let files = (response.data.value || [])
            .map((f: any) => ({ name: String(f.Filename || f.Name || ''), ts: String(f.LastUpdated || f.LastModified || f.Timestamp || '') }))
            .filter((f: any) => f.name);
        const lowerBound = opts.after || opts.since;
        if (lowerBound) files = files.filter((f: any) => !f.ts || f.ts >= lowerBound);
        files.sort((a: any, b: any) => (b.ts || b.name).localeCompare(a.ts || a.name));

        const top = opts.top ?? 2000;
        const maxFiles = 300;
        const entries: any[] = [];
        const keep = (e: any) => {
            const t = String(e.TimeStamp || '');
            if (opts.since && t < opts.since) return false;
            if (opts.after && t <= opts.after) return false;
            if (opts.before && t >= opts.before) return false;
            return true;
        };
        const batchSize = 8;
        for (let i = 0; i < Math.min(files.length, maxFiles) && entries.length < top; i += batchSize) {
            const batch = files.slice(i, Math.min(i + batchSize, maxFiles));
            const parsed = await Promise.all(batch.map(async (f: any) => {
                const key = `${instanceName}|${f.name}|${f.ts}`;
                const hit = f.ts ? this.processLogCache.get(key) : undefined;
                if (hit) return hit;
                try {
                    const rows = this.parseProcessLogFile(f.name, f.ts, await this.getErrorLog(instanceName, f.name));
                    if (f.ts) this.processLogCache.set(key, rows);
                    return rows;
                } catch {
                    return [];
                }
            }));
            for (const rows of parsed) entries.push(...rows.filter(keep));
        }
        if (this.processLogCache.size > 5000) this.processLogCache.clear();
        entries.sort((a, b) => String(a.TimeStamp).localeCompare(String(b.TimeStamp)));
        return entries.length > top ? entries.slice(entries.length - top) : entries;
    }

    public async getMessageLogEntries(instanceName: string, top: number = 200): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        if (await this.isV12(instanceName)) {
            return this.getV12ProcessLogEntries(instanceName, { top });
        }
        try {
            // Fetches the latest 'top' entries, descending by timestamp
            const response = await axios.get(`${cfg.url}/api/v1/MessageLogEntries?$top=${top}&$orderby=TimeStamp desc`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            // Return sorted ascending so the log reads top-to-bottom chronologically
            return (response.data.value || []).reverse();
        } catch (error: any) {
            console.error(`Error fetching message log for ${instanceName}:`, error.message);
            throw new Error(`Failed to fetch message log: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // Message-log entries within a lookback window (ascending), for process-run
    // analysis. Capped by `top` to stay responsive on busy servers.
    public async getMessageLogEntriesWindow(instanceName: string, sinceIso: string, top: number = 20000): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        if (await this.isV12(instanceName)) {
            return this.getV12ProcessLogEntries(instanceName, { since: sinceIso, top });
        }
        const filterStr = encodeURIComponent(`TimeStamp ge ${sinceIso}`);
        const response = await axios.get(
            `${cfg.url}/api/v1/MessageLogEntries?$filter=${filterStr}&$orderby=TimeStamp asc&$top=${top}`,
            { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 120000 }
        );
        return response.data.value || [];
    }

    public async getMessageLogEntriesSince(instanceName: string, timestamp: string): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        try {
            if (await this.isV12(instanceName)) {
                return await this.getV12ProcessLogEntries(instanceName, { after: timestamp, top: 5000 });
            }
            // Filters for entries strictly newer than the given timestamp
            const filterStr = encodeURIComponent(`TimeStamp gt ${timestamp}`);
            // Fetch all newer, ordered ascending
            const response = await axios.get(`${cfg.url}/api/v1/MessageLogEntries?$filter=${filterStr}&$orderby=TimeStamp asc`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            return response.data.value || [];
        } catch (error: any) {
            console.error(`Error fetching message log delta for ${instanceName}:`, error.message);
            return []; // Return empty on delta error to avoid breaking the polling loop
        }
    }

    public async getMessageLogEntriesBefore(instanceName: string, timestamp: string, top: number = 1000): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        try {
            if (await this.isV12(instanceName)) {
                return await this.getV12ProcessLogEntries(instanceName, { before: timestamp, top });
            }
            const filterStr = encodeURIComponent(`TimeStamp lt ${timestamp}`);
            const response = await axios.get(`${cfg.url}/api/v1/MessageLogEntries?$filter=${filterStr}&$top=${top}&$orderby=TimeStamp desc`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            return (response.data.value || []).reverse();
        } catch (error: any) {
            throw new Error(`Failed to fetch older log entries: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- CUBES & RULES (FINAL FIX) ---

    public async getCubes(instanceName: string, type: 'all' | 'normal' | 'control' = 'normal'): Promise<TM1Object[]> {
        const cfg = this.getConfig(instanceName);
        let filterStr = '';
        if (type === 'normal') filterStr = "&$filter=not startswith(Name,'}')";
        else if (type === 'control') filterStr = "&$filter=startswith(Name,'}')";

        try {
            const response = await axios.get(`${cfg.url}/api/v1/Cubes?$select=Name${filterStr}`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            this.updateCookieFromResponse(instanceName, response);
            if (!response.data || !response.data.value) {
                const responseStr = typeof response.data === 'string' ? response.data.substring(0, 200) : JSON.stringify(response.data);
                console.error(`[TM1 API Error] Unexpected response format for getCubes:`, response.data);
                throw new Error(`Unexpected response from server: ${responseStr}...`);
            }
            return (response.data.value as TM1Object[]).sort((a, b) => a.Name.localeCompare(b.Name));
        } catch (error: any) {
            this.handleError(instanceName, 'getCubes', error);
            throw new Error(`getCubes failed: ${error.response?.status} - ${error.message}`);
        }
    }

    public async getRuleContent(instanceName: string, cubeName: string): Promise<string> {
        const cfg = this.getConfig(instanceName);
        const encodedName = encodeURIComponent(cubeName).replace(/'/g, "''");

        // Dein funktionierender Pfad
        const url = `${cfg.url}/api/v1/Cubes('${encodedName}')/Rules`;

        try {
            const response = await axios.get(url, {
                httpsAgent: this.httpsAgent,
                headers: { ...this.getHeaders(instanceName), 'Accept': 'application/json' }
            });

            const data = response.data;

            // CASE 1: value ist direkt der String (Dein Szenario)
            if (typeof data.value === 'string') {
                return data.value;
            }

            // CASE 2: value ist Array (Standard OData Collection)
            if (data.value && Array.isArray(data.value)) {
                if (data.value.length > 0 && data.value[0].Rules) return data.value[0].Rules;
                return "";
            }

            // CASE 3: Direktes Rules Property
            if (data.Rules) return data.Rules;

            return "";

        } catch (error: any) {
            // 404 -> Keine Rule
            if (error.response && error.response.status === 404) return "";
            // Andere Fehler werfen
            throw new Error(`Error with Rule ${cubeName}: ${error.message}`);
        }
    }

    public async updateRule(instanceName: string, cubeName: string, ruleContent: string, signal?: AbortSignal): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const encodedName = encodeURIComponent(cubeName).replace(/'/g, "''");

        const url = `${cfg.url}/api/v1/Cubes('${encodedName}')`;
        const payload = { Rules: ruleContent };

        try {
            await axios.patch(url, payload, {
                httpsAgent: this.httpsAgent,
                headers: {
                    ...this.getHeaders(instanceName),
                    'Content-Type': 'application/json'
                },
                signal
            });
        } catch (error: any) {
            if (axios.isCancel(error) || error.code === 'ERR_CANCELED') throw new Error('RULE_SAVE_CANCELLED');
            console.error(`Error saving rule for ${cubeName}:`, error.message);
            const rawMsg = error.response?.data?.error?.message;
            const tm1Error = (typeof rawMsg === 'object' && rawMsg?.value) ? rawMsg.value : (rawMsg || error.message);

            this._throwRuleSyntaxError(tm1Error);
            throw new Error(`Save failed: ${tm1Error}`);
        }

        // Post-save: Check rule compilation via tm1.CheckRules (equivalent to tm1.Compile for processes)
        const checkUrl = `${cfg.url}/api/v1/Cubes('${encodedName}')/tm1.CheckRules`;
        const checkResp = await axios.post(checkUrl, {}, {
            httpsAgent: this.httpsAgent,
            headers: this.getHeaders(instanceName)
        });
        const errors = checkResp.data?.value;
        if (errors && errors.length > 0) {
            const firstErr = errors[0];
            const lineNumber = firstErr.LineNumber ?? firstErr.Line ?? 1;
            const message = firstErr.Message ?? firstErr.Description ?? JSON.stringify(firstErr);
            const err: any = new Error(`Rule Syntax Error:\n${errors.map((e: any) => `Line ${e.LineNumber ?? e.Line ?? '?'}: ${e.Message ?? e.Description ?? JSON.stringify(e)}`).join('\n')}`);
            err.ruleSyntaxError = {
                LineNumber: lineNumber,
                Message: message
            };
            throw err;
        }
    }

    private _throwRuleSyntaxError(tm1Error: string): void {
        // Parse line number from TM1 rule error messages
        // Typical formats: "...line 5: ..." or "...Line: 5 ..." or "Error at line 5, ..."
        const lineMatch = tm1Error.match(/line[:\s]+?(\d+)/i);
        if (lineMatch) {
            const err: any = new Error(`Syntax Error: ${tm1Error}`);
            err.ruleSyntaxError = {
                LineNumber: parseInt(lineMatch[1], 10),
                Message: tm1Error
            };
            throw err;
        }
    }

    /** Returns the ordered dimension names of a cube. */
    public async getCubeDimensionNames(instanceName: string, cubeName: string): Promise<string[]> {
        const cfg = this.getConfig(instanceName);
        const enc = encodeURIComponent(cubeName).replace(/'/g, "''");
        const resp = await axios.get(`${cfg.url}/api/v1/Cubes('${enc}')/Dimensions?$select=Name`, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
        });
        this.updateCookieFromResponse(instanceName, resp);
        return (resp.data?.value || []).map((d: any) => d.Name);
    }

    /**
     * Validates cube rule text WITHOUT saving (and without re-feeding the real
     * cube): creates a throwaway cube with the same dimensions, applies the rule
     * there so TM1 compiles it, runs tm1.CheckRules, then deletes the temp cube.
     * The empty temp cube makes feeder processing instant, so the real cube is
     * only ever saved once — with valid, correct rules.
     */
    public async checkRuleSyntax(instanceName: string, cubeName: string, rules: string): Promise<{ ok: boolean; message: string }> {
        const dims = await this.getCubeDimensionNames(instanceName, cubeName);
        if (!dims.length) throw new Error(`Cube '${cubeName}' not found or has no dimensions.`);
        const cfg = this.getConfig(instanceName);
        const tempCube = '}pa-code.rulecheck.' + Date.now() + '.' + Math.floor(Math.random() * 1e6);
        await this.createCube(instanceName, tempCube, dims);
        try {
            const enc = encodeURIComponent(tempCube).replace(/'/g, "''");
            let compileError = '';
            try {
                await axios.patch(`${cfg.url}/api/v1/Cubes('${enc}')`, { Rules: rules }, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000
                });
            } catch (e: any) {
                const raw = e.response?.data?.error?.message;
                compileError = (typeof raw === 'object' && raw?.value) ? raw.value : (raw || e.message);
            }
            let errors: any[] = [];
            try {
                const resp = await axios.post(`${cfg.url}/api/v1/Cubes('${enc}')/tm1.CheckRules`, {}, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000
                });
                errors = resp.data?.value || [];
            } catch { /* ignore — fall back to the compile error */ }
            if (errors.length) {
                return { ok: false, message: errors.map((er: any) => `Line ${er.LineNumber ?? er.Line ?? '?'}: ${er.Message ?? er.Description ?? JSON.stringify(er)}`).join('\n') };
            }
            if (compileError) { return { ok: false, message: compileError }; }
            return { ok: true, message: 'Rule syntax OK.' };
        } finally {
            try { await this.deleteCube(instanceName, tempCube); } catch { /* best-effort cleanup */ }
        }
    }

    /**
     * Pull All mit "Chunking" (Stapelverarbeitung), um 460 Requests zu bewältigen
     */
    public async getAllRulesDetails(instanceName: string, type: 'all' | 'normal' | 'control' = 'normal'): Promise<{ CubeName: string, Content: string }[]> {
        const cfg = this.getConfig(instanceName);

        let filterStr = '';
        if (type === 'normal') filterStr = "&$filter=not startswith(Name,'}')";
        else if (type === 'control') filterStr = "&$filter=startswith(Name,'}')";

        // 1. Liste aller Cubes
        const response = await axios.get(`${cfg.url}/api/v1/Cubes?$select=Name${filterStr}`, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
        });
        const cubes = response.data.value;

        const results: { CubeName: string, Content: string }[] = [];

        // 2. In 20er Häppchen verarbeiten
        const chunkSize = 20;
        for (let i = 0; i < cubes.length; i += chunkSize) {
            const chunk = cubes.slice(i, i + chunkSize);

            const tasks = chunk.map(async (cube: any) => {
                try {
                    const content = await this.getRuleContent(instanceName, cube.Name);
                    if (content && content.trim().length > 0) {
                        return { CubeName: cube.Name, Content: content };
                    }
                } catch (e) { /* ignore */ }
                return null;
            });

            const chunkResults = await Promise.all(tasks);
            const valid = chunkResults.filter((r): r is { CubeName: string, Content: string } => r !== null);
            results.push(...valid);
        }

        return results;
    }

    // --- INTELLISENSE: Cubes, Dimensions, Elements ---
    public async getCubeNames(instanceName: string): Promise<string[]> {
        if (this.cubeCache.has(instanceName)) return this.cubeCache.get(instanceName)!;
        const cfg = this.getConfig(instanceName);
        const res = await axios.get(`${cfg.url}/api/v1/Cubes?$select=Name&$top=5000`, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000
        });
        const names: string[] = (res.data.value || []).map((c: any) => c.Name as string);
        this.cubeCache.set(instanceName, names);
        return names;
    }

    public async getDimensionNames(instanceName: string): Promise<string[]> {
        if (this.dimensionCache.has(instanceName)) return this.dimensionCache.get(instanceName)!;
        const cfg = this.getConfig(instanceName);
        const res = await axios.get(`${cfg.url}/api/v1/Dimensions?$select=Name&$top=5000`, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000
        });
        const names: string[] = (res.data.value || []).map((d: any) => d.Name as string);
        this.dimensionCache.set(instanceName, names);
        return names;
    }

    public async getElementNames(instanceName: string, dimensionName: string): Promise<string[]> {
        if (!this.elementCache.has(instanceName)) this.elementCache.set(instanceName, new Map());
        const dimMap = this.elementCache.get(instanceName)!;
        if (dimMap.has(dimensionName)) return dimMap.get(dimensionName)!;
        const cfg = this.getConfig(instanceName);
        const encoded = encodeURIComponent(dimensionName);
        const res = await axios.get(
            `${cfg.url}/api/v1/Dimensions('${encoded}')/Hierarchies('${encoded}')/Elements?$select=Name&$top=5000`,
            { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
        );
        const names: string[] = (res.data.value || []).map((e: any) => e.Name as string);
        dimMap.set(dimensionName, names);
        return names;
    }

    public async getSubsetNames(instanceName: string, dimensionName: string): Promise<string[]> {
        if (!this.subsetCache.has(instanceName)) this.subsetCache.set(instanceName, new Map());
        const dimMap = this.subsetCache.get(instanceName)!;
        if (dimMap.has(dimensionName)) return dimMap.get(dimensionName)!;
        const cfg = this.getConfig(instanceName);
        const encoded = encodeURIComponent(dimensionName);
        const res = await axios.get(
            `${cfg.url}/api/v1/Dimensions('${encoded}')/Hierarchies('${encoded}')/Subsets?$select=Name&$top=1000`,
            { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
        );
        const names: string[] = (res.data.value || []).map((s: any) => s.Name as string);
        dimMap.set(dimensionName, names);
        return names;
    }

    public async getAttributeNames(instanceName: string, dimensionName: string): Promise<string[]> {
        if (!this.attributeCache.has(instanceName)) this.attributeCache.set(instanceName, new Map());
        const dimMap = this.attributeCache.get(instanceName)!;
        if (dimMap.has(dimensionName)) return dimMap.get(dimensionName)!;
        const cfg = this.getConfig(instanceName);
        const encoded = encodeURIComponent(dimensionName);
        const res = await axios.get(
            `${cfg.url}/api/v1/Dimensions('${encoded}')/Hierarchies('${encoded}')/ElementAttributes?$select=Name&$top=1000`,
            { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
        );
        const names: string[] = (res.data.value || []).map((a: any) => a.Name as string);
        dimMap.set(dimensionName, names);
        return names;
    }

    public clearIntelliSenseCache(instanceName?: string): void {
        if (instanceName) {
            this.cubeCache.delete(instanceName);
            this.dimensionCache.delete(instanceName);
            this.elementCache.delete(instanceName);
            this.subsetCache.delete(instanceName);
            this.attributeCache.delete(instanceName);
        } else {
            this.cubeCache.clear();
            this.dimensionCache.clear();
            this.elementCache.clear();
            this.subsetCache.clear();
            this.attributeCache.clear();
        }
    }

    // --- TI DEBUGGING ---

    /**
     * Get all TM1 server configuration parameters (flat, read-only).
     */
    public async getConfiguration(instanceName: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(`${cfg.url}/api/v1/Configuration`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000
            });
            this.updateCookieFromResponse(instanceName, response);
            return response.data;
        } catch (error: any) {
            this.handleError(instanceName, 'getConfiguration', error);
            throw new Error(`Failed to load configuration: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Get TM1 static configuration (nested structure matching tm1s.cfg sections, writable).
     */
    public async getStaticConfiguration(instanceName: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(`${cfg.url}/api/v1/StaticConfiguration`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000
            });
            this.updateCookieFromResponse(instanceName, response);
            return response.data;
        } catch (error: any) {
            this.handleError(instanceName, 'getStaticConfiguration', error);
            throw new Error(`Failed to load static configuration: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Update one or more TM1 server configuration parameters via StaticConfiguration.
     * Updates the .cfg file and triggers TM1 to re-read it.
     * params should be in nested format: { "SectionName": { "ParamName": value } }
     */
    public async updateConfigurationParameter(instanceName: string, params: Record<string, any>): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            await axios.patch(`${cfg.url}/api/v1/StaticConfiguration`, params, {
                httpsAgent: this.httpsAgent,
                headers: { ...this.getHeaders(instanceName), 'Content-Type': 'application/json' }
            });
        } catch (error: any) {
            this.handleError(instanceName, 'updateConfigurationParameter', error);
            throw new Error(`Failed to update configuration: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Find which section a parameter belongs to in StaticConfiguration,
     * then update it via PATCH with the correct nested structure.
     * If the parameter is not found (unset/default), tries each section until one succeeds.
     */
    public async updateConfigurationParameterByName(instanceName: string, paramName: string, value: any, section?: string): Promise<void> {
        const staticConfig = await this.getStaticConfiguration(instanceName);

        // Handle dot-separated names (e.g., "TI.EnableTIDebugging" from sub-sections)
        const nameParts = paramName.split('.');
        const leafName = nameParts[nameParts.length - 1];

        // Deep recursive search using the leaf parameter name
        const path = this._findParamPath(staticConfig, leafName);
        if (path) {
            let body: any = value;
            for (let i = path.length - 1; i >= 0; i--) {
                body = { [path[i]]: body };
            }
            await this.updateConfigurationParameter(instanceName, body);
            return;
        }

        // Parameter not found in current config (may be unset with default value).
        // Build properly nested body from name parts.
        const buildNestedBody = (parts: string[], val: any): any => {
            let body: any = val;
            for (let i = parts.length - 1; i >= 0; i--) {
                body = { [parts[i]]: body };
            }
            return body;
        };

        // If section is known, try it first with proper nesting
        if (section) {
            try {
                await this.updateConfigurationParameter(instanceName, { [section]: buildNestedBody(nameParts, value) });
                return;
            } catch {
                // Fall through to brute force
            }
        }

        // Try each top-level section until PATCH succeeds.
        const sections = Object.keys(staticConfig).filter(k =>
            !k.startsWith('@odata') && !k.startsWith('odata') &&
            staticConfig[k] && typeof staticConfig[k] === 'object' && !Array.isArray(staticConfig[k])
        );

        for (const sec of sections) {
            try {
                await this.updateConfigurationParameter(instanceName, { [sec]: buildNestedBody(nameParts, value) });
                return;
            } catch {
                // Section didn't accept this parameter, try next
            }
        }

        throw new Error(`Parameter '${paramName}' could not be set in any configuration section.`);
    }

    private _findParamPath(obj: any, target: string, path: string[] = []): string[] | null {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
        for (const [key, val] of Object.entries(obj)) {
            if (key.startsWith('@odata') || key.startsWith('odata')) continue;
            if (key === target && (typeof val !== 'object' || val === null)) {
                return [...path, key];
            }
            if (val && typeof val === 'object' && !Array.isArray(val)) {
                const found = this._findParamPath(val, target, [...path, key]);
                if (found) return found;
            }
        }
        return null;
    }

    /**
     * Check if EnableTIDebugging is set to true on the server.
     */
    public async checkTIDebuggingEnabled(instanceName: string): Promise<boolean> {
        const cfg = this.getConfig(instanceName);
        try {
            // Check the active (effective) configuration first
            const response = await axios.get(`${cfg.url}/api/v1/ActiveConfiguration`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 10000
            });
            this.updateCookieFromResponse(instanceName, response);
            // Search recursively for EnableTIDebugging in the nested response
            const val = this._findValueInConfig(response.data, 'EnableTIDebugging');
            if (val !== undefined) {
                return val === true || val === 'T' || val === 'true' || val === 't';
            }
            // Fallback: check flat Configuration endpoint
            const flatResponse = await axios.get(`${cfg.url}/api/v1/Configuration`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 10000
            });
            this.updateCookieFromResponse(instanceName, flatResponse);
            const flatVal = flatResponse.data?.EnableTIDebugging;
            if (flatVal !== undefined) {
                return flatVal === true || flatVal === 'T' || flatVal === 'true' || flatVal === 't';
            }
            // Parameter not found at all — assume disabled
            return false;
        } catch (error: any) {
            // If we can't check, let the debug call itself fail with a more specific error
            return true;
        }
    }

    private _findValueInConfig(obj: any, target: string): any {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
        for (const [key, val] of Object.entries(obj)) {
            if (key === target && (typeof val !== 'object' || val === null)) {
                return val;
            }
            if (val && typeof val === 'object' && !Array.isArray(val)) {
                const found = this._findValueInConfig(val, target);
                if (found !== undefined) return found;
            }
        }
        return undefined;
    }

    /**
     * Start a debug session for a TI process. Returns the ProcessDebugContext including the debug ID.
     */
    public async debugProcess(instanceName: string, processName: string, parameters: any[] = []): Promise<any> {
        const cfg = this.getConfig(instanceName);
        const encodedName = encodeURIComponent(processName).replace(/'/g, "''");
        const url = `${cfg.url}/api/v1/Processes('${encodedName}')/tm1.Debug?$expand=Breakpoints,Thread,CallStack($expand=Variables,Process($select=Name))`;
        try {
            const response = await axios.post(url, { Parameters: parameters }, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            this.updateCookieFromResponse(instanceName, response);
            return response.data;
        } catch (error: any) {
            this.handleError(instanceName, 'debugProcess', error);
            throw new Error(`Debug failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Fetch current debug context state (CallStack, Variables, Breakpoints).
     */
    public async debugGetState(instanceName: string, debugId: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        const url = `${cfg.url}/api/v1/ProcessDebugContexts('${debugId}')?$expand=Breakpoints,Thread,CallStack($expand=Variables,Process($select=Name))`;
        try {
            const response = await axios.get(url, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
            this.updateCookieFromResponse(instanceName, response);
            return response.data;
        } catch (error: any) {
            this.handleError(instanceName, 'debugGetState', error);
            throw new Error(`Debug get state failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Step Over: execute next line; if it's ExecuteProcess, do NOT step into it.
     */
    public async debugStepOver(instanceName: string, debugId: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        await axios.post(`${cfg.url}/api/v1/ProcessDebugContexts('${debugId}')/tm1.StepOver`, {}, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
        });
        // Small delay for TM1 to process (required for TM1 <= 11.8)
        await new Promise(resolve => setTimeout(resolve, 100));
        return this.debugGetState(instanceName, debugId);
    }

    /**
     * Step In: if next line is ExecuteProcess, step into the sub-process.
     */
    public async debugStepIn(instanceName: string, debugId: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        await axios.post(`${cfg.url}/api/v1/ProcessDebugContexts('${debugId}')/tm1.StepIn`, {}, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
        });
        await new Promise(resolve => setTimeout(resolve, 100));
        return this.debugGetState(instanceName, debugId);
    }

    /**
     * Step Out: resume execution until the current process finishes.
     */
    public async debugStepOut(instanceName: string, debugId: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        await axios.post(`${cfg.url}/api/v1/ProcessDebugContexts('${debugId}')/tm1.StepOut`, {}, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
        });
        await new Promise(resolve => setTimeout(resolve, 100));
        return this.debugGetState(instanceName, debugId);
    }

    /**
     * Continue: resume execution until the next breakpoint or end.
     */
    public async debugContinue(instanceName: string, debugId: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        await axios.post(`${cfg.url}/api/v1/ProcessDebugContexts('${debugId}')/tm1.Continue`, {}, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
        });
        await new Promise(resolve => setTimeout(resolve, 100));
        return this.debugGetState(instanceName, debugId);
    }

    /**
     * Add breakpoints to a debug session.
     * Each breakpoint: { "@odata.type": "#ibm.tm1.api.v1.ProcessDebugContextLineBreakpoint", ID, Enabled, HitMode, Expression, ProcessName, Procedure, LineNumber }
     */
    public async debugAddBreakpoints(instanceName: string, debugId: string, breakpoints: any[]): Promise<any> {
        const cfg = this.getConfig(instanceName);
        const url = `${cfg.url}/api/v1/ProcessDebugContexts('${debugId}')/Breakpoints`;
        try {
            const response = await axios.post(url, breakpoints, {
                httpsAgent: this.httpsAgent,
                headers: { ...this.getHeaders(instanceName), 'Content-Type': 'application/json' }
            });
            this.updateCookieFromResponse(instanceName, response);
            return response.data;
        } catch (error: any) {
            this.handleError(instanceName, 'debugAddBreakpoints', error);
            throw new Error(`Add breakpoints failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Remove a breakpoint from a debug session.
     */
    public async debugRemoveBreakpoint(instanceName: string, debugId: string, breakpointId: number): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const url = `${cfg.url}/api/v1/ProcessDebugContexts('${debugId}')/Breakpoints('${breakpointId}')`;
        try {
            await axios.delete(url, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName)
            });
        } catch (error: any) {
            this.handleError(instanceName, 'debugRemoveBreakpoint', error);
            throw new Error(`Remove breakpoint failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- FILE MANAGER ---

    private static readonly VIRTUAL_ERROR_LOGS = '##ErrorLogs##';

    /**
     * List files and folders in a given path via the Contents API.
     * path = '' for root (lists top-level folders + virtual Error Logs folder),
     * or 'Blobs/subfolder' for deeper paths.
     */
    public async getFileContents(instanceName: string, folderPath: string = ''): Promise<any[]> {
        const cfg = this.getConfig(instanceName);

        // Virtual Error Logs folder
        if (folderPath === TM1Service.VIRTUAL_ERROR_LOGS) {
            return this._getErrorLogFileList(instanceName);
        }

        if (!folderPath) {
            // Root level: list all top-level containers + virtual folders
            const url = `${cfg.url}/api/v1/Contents`;
            try {
                const response = await axios.get(url, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
                });
                const items = response.data.value || [];
                // Add virtual Error Logs folder
                items.push({
                    Name: 'Error Logs',
                    '@odata.type': '#ibm.tm1.api.v1.Folder',
                    _virtualPath: TM1Service.VIRTUAL_ERROR_LOGS
                });
                return items;
            } catch (error: any) {
                throw new Error(`Failed to list files: ${error.response?.data?.error?.message || error.message}`);
            }
        } else {
            // Inside a folder: /api/v1/Contents('folder1')/Contents('folder2')/Contents
            const parts = folderPath.split('/').filter(p => p.length > 0);
            let url = `${cfg.url}/api/v1`;
            for (const part of parts) {
                const encoded = encodeURIComponent(part).replace(/'/g, "''");
                url += `/Contents('${encoded}')`;
            }
            url += '/Contents';
            try {
                const response = await axios.get(url, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
                });
                return response.data.value || [];
            } catch (error: any) {
                throw new Error(`Failed to list files: ${error.response?.data?.error?.message || error.message}`);
            }
        }
    }

    /**
     * Get file content as binary (Buffer).
     * filePath e.g. 'Blobs/myfile.txt' or '##ErrorLogs##/TM1ProcessError_xxx.log'
     */
    public async getFileContent(instanceName: string, filePath: string): Promise<Buffer> {
        // Error log file
        if (filePath.startsWith(TM1Service.VIRTUAL_ERROR_LOGS + '/')) {
            const logName = filePath.substring(TM1Service.VIRTUAL_ERROR_LOGS.length + 1);
            const content = await this.getErrorLog(instanceName, logName);
            return Buffer.from(content, 'utf-8');
        }

        const cfg = this.getConfig(instanceName);
        const parts = filePath.split('/').filter(p => p.length > 0);
        let url = `${cfg.url}/api/v1`;
        for (const part of parts) {
            const encoded = encodeURIComponent(part).replace(/'/g, "''");
            url += `/Contents('${encoded}')`;
        }
        url += '/Content';
        try {
            const response = await axios.get(url, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName),
                responseType: 'arraybuffer', timeout: 60000
            });
            return Buffer.from(response.data);
        } catch (error: any) {
            throw new Error(`Failed to get file: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * List all error log files via /api/v1/ErrorLogFiles.
     * Returns items shaped like Contents API entries.
     */
    private async _getErrorLogFileList(instanceName: string): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(`${cfg.url}/api/v1/ErrorLogFiles`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            const logs = response.data.value || [];
            return logs.map((l: any) => ({
                Name: l.Filename || l.Name || '',
                '@odata.type': '#ibm.tm1.api.v1.Document',
                Size: l.Size ?? null,
                LastUpdated: l.LastModified || l.LastUpdated || null
            }));
        } catch (error: any) {
            throw new Error(`Failed to list error logs: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- SECURITY GROUPS ---

    public async getSecurityGroups(instanceName: string): Promise<{ Name: string; Users: { Name: string; FriendlyName?: string }[] }[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(`${cfg.url}/api/v1/Groups?$expand=Users($select=Name,FriendlyName)&$select=Name`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return (response.data.value || []).sort((a: any, b: any) => a.Name.localeCompare(b.Name));
        } catch (error: any) {
            throw new Error(`Failed to get security groups: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getUsers(instanceName: string): Promise<{ Name: string; FriendlyName?: string }[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(`${cfg.url}/api/v1/Users?$select=Name,FriendlyName`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return (response.data.value || []).sort((a: any, b: any) => a.Name.localeCompare(b.Name));
        } catch (error: any) {
            throw new Error(`Failed to get users: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Users plus an `isAdmin` flag (member of a TM1 admin group). Used to offer a
     * searchable impersonation picker and to warn that TM1 forbids impersonating
     * administrators (which fails with 403).
     */
    public async getUsersForImpersonation(instanceName: string): Promise<{ Name: string; FriendlyName?: string; isAdmin: boolean }[]> {
        const cfg = this.getConfig(instanceName);
        const response = await axios.get(`${cfg.url}/api/v1/Users?$select=Name,FriendlyName&$expand=Groups($select=Name)`, {
            httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
        });
        this.updateCookieFromResponse(instanceName, response);
        const adminGroups = new Set(['ADMIN', 'DATAADMIN', 'SECURITYADMIN', 'OPERATIONSADMIN']);
        return (response.data.value || []).map((u: any) => ({
            Name: u.Name,
            FriendlyName: u.FriendlyName,
            isAdmin: (u.Groups || []).some((g: any) => adminGroups.has(String(g.Name || '').toUpperCase()))
        })).sort((a: any, b: any) => a.Name.localeCompare(b.Name));
    }

    public async addUserToGroup(instanceName: string, userName: string, groupName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            // Read current groups of the user
            const userRes = await axios.get(
                `${cfg.url}/api/v1/Users('${encodeURIComponent(userName)}')?$expand=Groups($select=Name)`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, userRes);

            const currentGroups: string[] = (userRes.data.Groups || []).map((g: any) => g.Name);
            if (currentGroups.includes(groupName)) return; // already a member

            // Build full list including the new group
            const allGroups = [...currentGroups, groupName].map(g => ({ '@odata.id': `Groups('${g}')` }));

            const response = await axios.patch(
                `${cfg.url}/api/v1/Users('${encodeURIComponent(userName)}')`,
                { Groups: allGroups },
                { httpsAgent: this.httpsAgent, headers: { ...this.getHeaders(instanceName), 'Content-Type': 'application/json' }, timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to add user '${userName}' to group '${groupName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async removeUserFromGroup(instanceName: string, userName: string, groupName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            // Read current groups of the user
            const userRes = await axios.get(
                `${cfg.url}/api/v1/Users('${encodeURIComponent(userName)}')?$expand=Groups($select=Name)`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, userRes);

            const currentGroups: string[] = (userRes.data.Groups || []).map((g: any) => g.Name);
            if (!currentGroups.includes(groupName)) return; // not a member

            // Build list without the target group
            const remainingGroups = currentGroups.filter(g => g !== groupName).map(g => ({ '@odata.id': `Groups('${g}')` }));

            const response = await axios.patch(
                `${cfg.url}/api/v1/Users('${encodeURIComponent(userName)}')`,
                { Groups: remainingGroups },
                { httpsAgent: this.httpsAgent, headers: { ...this.getHeaders(instanceName), 'Content-Type': 'application/json' }, timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to remove user '${userName}' from group '${groupName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async createUser(instanceName: string, userName: string, friendlyName?: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const body: any = { Name: userName };
            if (friendlyName) body.FriendlyName = friendlyName;
            const response = await axios.post(
                `${cfg.url}/api/v1/Users`,
                body,
                { httpsAgent: this.httpsAgent, headers: { ...this.getHeaders(instanceName), 'Content-Type': 'application/json' }, timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to create user '${userName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async deleteUser(instanceName: string, userName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.delete(
                `${cfg.url}/api/v1/Users('${encodeURIComponent(userName)}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to delete user '${userName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async createGroup(instanceName: string, groupName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.post(
                `${cfg.url}/api/v1/Groups`,
                { Name: groupName },
                { httpsAgent: this.httpsAgent, headers: { ...this.getHeaders(instanceName), 'Content-Type': 'application/json' }, timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to create group '${groupName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async deleteGroup(instanceName: string, groupName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.delete(
                `${cfg.url}/api/v1/Groups('${encodeURIComponent(groupName)}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to delete group '${groupName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- MDX WIZARD: DIMENSIONS & HIERARCHIES ---

    public async getDimensions(instanceName: string): Promise<{ Name: string }[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(`${cfg.url}/api/v1/Dimensions?$select=Name`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return (response.data.value || []).sort((a: any, b: any) => a.Name.localeCompare(b.Name));
        } catch (error: any) {
            throw new Error(`Failed to get dimensions: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getCubeDimensions(instanceName: string, cubeName: string): Promise<{ Name: string; Hierarchies: { Name: string }[] }[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Cubes('${encodeURIComponent(cubeName)}')/Dimensions?$select=Name&$expand=Hierarchies($select=Name)`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return response.data.value || [];
        } catch (error: any) {
            throw new Error(`Failed to get cube dimensions: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getHierarchies(instanceName: string, dimensionName: string): Promise<{ Name: string }[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')/Hierarchies?$select=Name`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return response.data.value || [];
        } catch (error: any) {
            throw new Error(`Failed to get hierarchies: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getHierarchyAttributes(instanceName: string, dimensionName: string, hierarchyName: string): Promise<{ Name: string; Type: string }[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')/Hierarchies('${encodeURIComponent(hierarchyName)}')/ElementAttributes?$select=Name,Type`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return response.data.value || [];
        } catch (error: any) {
            throw new Error(`Failed to get attributes: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getHierarchyLevelCount(instanceName: string, dimensionName: string, hierarchyName: string): Promise<number> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')/Hierarchies('${encodeURIComponent(hierarchyName)}')/Levels/$count`, {
                httpsAgent: this.httpsAgent, headers: { ...this.getHeaders(instanceName), 'Accept': 'text/plain' }, timeout: 15000
            });
            this.updateCookieFromResponse(instanceName, response);
            return parseInt(response.data, 10) || 0;
        } catch {
            return 0;
        }
    }

    public async getConsolidatedElements(instanceName: string, dimensionName: string, hierarchyName: string): Promise<{ Name: string }[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')/Hierarchies('${encodeURIComponent(hierarchyName)}')/Elements?$select=Name&$filter=Type eq 3`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return (response.data.value || []).sort((a: any, b: any) => a.Name.localeCompare(b.Name));
        } catch (error: any) {
            throw new Error(`Failed to get elements: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getHierarchySubsets(instanceName: string, dimensionName: string, hierarchyName: string, isPrivate: boolean = false): Promise<{ Name: string; isPrivate: boolean }[]> {
        const cfg = this.getConfig(instanceName);
        const collection = isPrivate ? 'PrivateSubsets' : 'Subsets';
        try {
            const response = await axios.get(
            `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')/Hierarchies('${encodeURIComponent(hierarchyName)}')/${collection}?$select=Name`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return (response.data.value || [])
            .map((subset: any) => ({ Name: subset.Name, isPrivate }))
            .sort((a: any, b: any) => a.Name.localeCompare(b.Name));
        } catch (error: any) {
            throw new Error(`Failed to get ${isPrivate ? 'private ' : ''}subsets: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getHierarchyElements(instanceName: string, dimensionName: string, hierarchyName: string, top: number = 5000): Promise<string[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')/Hierarchies('${encodeURIComponent(hierarchyName)}')/Elements?$select=Name&$top=${top}`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return (response.data.value || []).map((e: any) => e.Name);
        } catch (error: any) {
            throw new Error(`Failed to get elements: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- SUBSET EDITOR SUPPORT ---

    /**
     * Fetches all data needed to render the Subset Editor tree for a hierarchy:
     * elements (with Type/Level and all attribute values including aliases) and
     * the parent/child edges. Element Type: 1=Numeric (N), 2=String (S),
     * 3=Consolidated (C).
     */
    public async getSubsetEditorData(instanceName: string, dimensionName: string, hierarchyName: string, top: number = 50000): Promise<{
        elements: { Name: string; Type: number; Level: number; Attributes: Record<string, any> }[];
        edges: { ParentName: string; ComponentName: string; Weight: number }[];
        aliasAttributes: string[];
        attributes: { Name: string; Type: string }[];
    }> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName);
        const hierEnc = encodeURIComponent(hierarchyName);
        const base = `${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')`;
        try {
            // Elements with attribute values. Some TM1 versions reject selecting the
            // open "Attributes" property — fall back to a plain element projection so
            // the tree still loads (aliases/attributes just won't be available).
            const fetchElements = async () => {
                try {
                    return await axios.get(`${base}/Elements?$select=Name,Type,Level,Attributes&$top=${top}`, {
                        httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000
                    });
                } catch (e: any) {
                    return await axios.get(`${base}/Elements?$select=Name,Type,Level&$top=${top}`, {
                        httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000
                    });
                }
            };
            const [elemResp, edgeResp, attrResp] = await Promise.all([
                fetchElements(),
                axios.get(`${base}/Edges?$select=ParentName,ComponentName,Weight&$top=${top * 4}`, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000
                }),
                axios.get(`${base}/ElementAttributes?$select=Name,Type`, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
                })
            ]);
            this.updateCookieFromResponse(instanceName, elemResp);

            const attributes = (attrResp.data.value || []).map((a: any) => ({ Name: a.Name, Type: a.Type }));
            // Attribute Type "Alias" identifies alias attributes
            const aliasAttributes = attributes.filter((a: any) => (a.Type || '').toLowerCase() === 'alias').map((a: any) => a.Name);

            return {
                elements: (elemResp.data.value || []).map((e: any) => ({
                    Name: e.Name,
                    Type: e.Type,
                    Level: e.Level,
                    Attributes: e.Attributes || {}
                })),
                edges: (edgeResp.data.value || []).map((e: any) => ({
                    ParentName: e.ParentName,
                    ComponentName: e.ComponentName,
                    Weight: e.Weight
                })),
                aliasAttributes,
                attributes
            };
        } catch (error: any) {
            throw new Error(`Failed to load subset editor data: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Returns the content of an existing subset: either its MDX expression
     * (dynamic subset) or the explicit list of element names (static subset).
     */
    public async getSubsetContent(instanceName: string, dimensionName: string, hierarchyName: string, subsetName: string, isPrivate: boolean = false): Promise<{ mdx: string | null; elements: string[] }> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName);
        const hierEnc = encodeURIComponent(hierarchyName);
        const collection = isPrivate ? 'PrivateSubsets' : 'Subsets';
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')/${collection}('${encodeURIComponent(subsetName)}')?$expand=Elements($select=Name)`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            const data = response.data;
            const mdx = data.Expression && data.Expression.trim().length > 0 ? data.Expression : null;
            const elements = (data.Elements || []).map((e: any) => e.Name);
            return { mdx, elements };
        } catch (error: any) {
            throw new Error(`Failed to load subset '${subsetName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Creates or updates a subset. When `mdx` is provided a dynamic subset is
     * stored, otherwise a static subset with the given element list.
     * `isPublic=false` stores it as a private subset.
     */
    public async saveSubset(instanceName: string, dimensionName: string, hierarchyName: string, subsetName: string, isPublic: boolean, options: { mdx?: string; elements?: string[] }): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName);
        const hierEnc = encodeURIComponent(hierarchyName);
        const collection = isPublic ? 'Subsets' : 'PrivateSubsets';
        const collUrl = `${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')/${collection}`;

        const body: any = { Name: subsetName };
        if (options.mdx && options.mdx.trim().length > 0) {
            body.Expression = options.mdx;
        } else {
            // @odata.bind values must be RAW (quotes doubled, no percent-encoding).
            const dimRaw = dimensionName.replace(/'/g, "''");
            const hierRaw = hierarchyName.replace(/'/g, "''");
            const elems = options.elements || [];
            body['Elements@odata.bind'] = elems.map(e =>
                `Dimensions('${dimRaw}')/Hierarchies('${hierRaw}')/Elements('${String(e).replace(/'/g, "''")}')`);
        }

        try {
            await axios.post(collUrl, body, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
        } catch (error: any) {
            // If it already exists, update it via PATCH
            const status = error.response?.status;
            if (status === 409 || status === 500 || status === 400) {
                try {
                    const patchBody: any = {};
                    if (options.mdx && options.mdx.trim().length > 0) {
                        patchBody.Expression = options.mdx;
                    } else {
                        patchBody['Elements@odata.bind'] = body['Elements@odata.bind'];
                    }
                    await axios.patch(`${collUrl}('${encodeURIComponent(subsetName)}')`, patchBody, {
                        httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
                    });
                    return;
                } catch (patchError: any) {
                    throw new Error(`Failed to save subset: ${patchError.response?.data?.error?.message || patchError.message}`);
                }
            }
            throw new Error(`Failed to save subset: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- VIEWS ---

    public async getViews(instanceName: string, cubeName: string, isPrivate?: boolean): Promise<{ Name: string; type: string; isPrivate: boolean }[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const cubeEnc = encodeURIComponent(cubeName);
            if (isPrivate !== undefined) {
                const collection = isPrivate ? 'PrivateViews' : 'Views';
                const response = await axios.get(`${cfg.url}/api/v1/Cubes('${cubeEnc}')/${collection}?$select=Name`, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
                });
                this.updateCookieFromResponse(instanceName, response);
                return (response.data.value || [])
                    .map((view: any) => ({ Name: view.Name, type: 'native', isPrivate }))
                    .sort((a: any, b: any) => a.Name.localeCompare(b.Name));
            }
            // Public views live under /Views, the user's private views under
            // /PrivateViews — both must be listed (private ones were missing before).
            const [pubRes, privRes] = await Promise.all([
                axios.get(`${cfg.url}/api/v1/Cubes('${cubeEnc}')/Views?$select=Name`, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
                }).catch(() => ({ data: { value: [] } })),
                axios.get(`${cfg.url}/api/v1/Cubes('${cubeEnc}')/PrivateViews?$select=Name`, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
                }).catch(() => ({ data: { value: [] } }))
            ]);
            this.updateCookieFromResponse(instanceName, pubRes as any);
            const views: { Name: string; type: string; isPrivate: boolean }[] = [];
            for (const v of (pubRes.data.value || [])) { views.push({ Name: v.Name, type: 'native', isPrivate: false }); }
            for (const v of (privRes.data.value || [])) { views.push({ Name: v.Name, type: 'native', isPrivate: true }); }
            // Public first, then private; alphabetical within each group.
            return views.sort((a, b) => (a.isPrivate === b.isPrivate) ? a.Name.localeCompare(b.Name) : (a.isPrivate ? 1 : -1));
        } catch (error: any) {
            throw new Error(`Failed to get views: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async deleteView(instanceName: string, cubeName: string, viewName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.delete(
                `${cfg.url}/api/v1/Cubes('${encodeURIComponent(cubeName)}')/Views('${encodeURIComponent(viewName)}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to delete view '${viewName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- SUBSETS ---

    public async getSubsets(instanceName: string, dimensionName: string): Promise<{ Name: string }[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')/Hierarchies('${encodeURIComponent(dimensionName)}')/Subsets?$select=Name&$top=10000`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, response);
            return (response.data.value || []).sort((a: any, b: any) => a.Name.localeCompare(b.Name));
        } catch (error: any) {
            throw new Error(`Failed to get subsets: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async deleteSubset(instanceName: string, dimensionName: string, subsetName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.delete(
                `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')/Hierarchies('${encodeURIComponent(dimensionName)}')/Subsets('${encodeURIComponent(subsetName)}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to delete subset '${subsetName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- DELETE PROCESS ---

    public async deleteProcess(instanceName: string, processName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.delete(
                `${cfg.url}/api/v1/Processes('${encodeURIComponent(processName)}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to delete process '${processName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Runs a one-off TI statement without leaving a process behind: creates a
     * temporary (control) process, compiles it, executes it, and deletes it
     * again — the "TI console" pattern used by Arc. `prolog` holds the code (the
     * Data tab can be used for row-loop code). Compile errors are thrown before
     * execution; a non-success run returns the TM1 error log when available.
     */
    public async executeTiCode(instanceName: string, prolog: string, data: string = ''): Promise<{ status: string; errorLog?: string }> {
        const tempName = '}pa-code.console.' + Date.now() + '.' + Math.floor(Math.random() * 1e6);
        await this.createProcess(instanceName, tempName);
        try {
            await this.updateProcessCode(instanceName, tempName, { Prolog: prolog, Metadata: '', Data: data, Epilog: '', PropertiesJSON: '' });
            const res = await this.executeProcess(instanceName, tempName);
            const status = String(res?.ProcessExecuteStatusCode || 'Unknown');
            let errorLog: string | undefined;
            const logName = res?.ErrorLogFile?.Filename || res?.ErrorLogFile?.Name;
            if (status !== 'CompletedSuccessfully' && logName) {
                try { errorLog = await this.getErrorLog(instanceName, logName); } catch { /* ignore */ }
            }
            return { status, errorLog };
        } finally {
            try { await this.deleteProcess(instanceName, tempName); } catch { /* best-effort cleanup */ }
        }
    }

    public async deleteCube(instanceName: string, cubeName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.delete(
                `${cfg.url}/api/v1/Cubes('${encodeURIComponent(cubeName)}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to delete cube '${cubeName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async deleteDimension(instanceName: string, dimensionName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.delete(
                `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to delete dimension '${dimensionName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- MODEL BUILDING (WRITE) ---

    /** Maps a loose element-type hint (N/S/C, numeric/string/consolidated, 1/2/3) to the TM1 REST type name. */
    private normElemType(t?: string): 'Numeric' | 'String' | 'Consolidated' {
        const s = String(t == null ? '' : t).trim().toLowerCase();
        if (s.startsWith('c') || s === '3' || s === 'consolidated') return 'Consolidated';
        if (s.startsWith('s') || s === '2' || s === 'string') return 'String';
        return 'Numeric';
    }

    /** Creates a dimension with a single (leaves) hierarchy of the given name (defaults to the dimension name). */
    public async createDimension(instanceName: string, dimensionName: string, hierarchyName?: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const hier = hierarchyName || dimensionName;
        try {
            const response = await axios.post(`${cfg.url}/api/v1/Dimensions`,
                { Name: dimensionName, Hierarchies: [{ Name: hier }] },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to create dimension '${dimensionName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /** Creates an additional hierarchy inside an existing dimension. */
    public async createHierarchy(instanceName: string, dimensionName: string, hierarchyName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName).replace(/'/g, "''");
        try {
            const response = await axios.post(`${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies`,
                { Name: hierarchyName },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to create hierarchy '${hierarchyName}' in '${dimensionName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Adds elements to a hierarchy (existing ones are skipped, not overwritten).
     * Uses individual POSTs so nothing already in the hierarchy is removed.
     */
    public async addElements(instanceName: string, dimensionName: string, hierarchyName: string, elements: { name: string; type?: string }[]): Promise<{ added: number; failed: number }> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName).replace(/'/g, "''");
        const hierEnc = encodeURIComponent(hierarchyName || dimensionName).replace(/'/g, "''");
        const url = `${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')/Elements`;
        let added = 0, failed = 0; let firstError: any;
        for (const e of elements) {
            try {
                await axios.post(url, { Name: e.name, Type: this.normElemType(e.type) },
                    { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
                added++;
            } catch (err: any) { failed++; if (!firstError) firstError = err; }
        }
        if (added === 0 && elements.length > 0) {
            throw new Error(`Failed to add elements to '${dimensionName}': ${firstError?.response?.data?.error?.message || firstError?.message || 'unknown error'}`);
        }
        return { added, failed };
    }

    /**
     * Adds consolidation edges (parent → child, with weight). Uses individual
     * POSTs so existing edges are preserved.
     */
    public async addEdges(instanceName: string, dimensionName: string, hierarchyName: string, edges: { parent: string; child: string; weight?: number }[]): Promise<{ added: number; failed: number }> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName).replace(/'/g, "''");
        const hierEnc = encodeURIComponent(hierarchyName || dimensionName).replace(/'/g, "''");
        const url = `${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')/Edges`;
        let added = 0, failed = 0; let firstError: any;
        for (const e of edges) {
            try {
                await axios.post(url, { ParentName: e.parent, ComponentName: e.child, Weight: e.weight == null ? 1 : e.weight },
                    { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
                added++;
            } catch (err: any) { failed++; if (!firstError) firstError = err; }
        }
        if (added === 0 && edges.length > 0) {
            throw new Error(`Failed to add edges to '${dimensionName}': ${firstError?.response?.data?.error?.message || firstError?.message || 'unknown error'}`);
        }
        return { added, failed };
    }

    /** Deletes a single element from a hierarchy. */
    public async deleteElement(instanceName: string, dimensionName: string, hierarchyName: string, elementName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName).replace(/'/g, "''");
        const hierEnc = encodeURIComponent(hierarchyName || dimensionName).replace(/'/g, "''");
        const elemEnc = encodeURIComponent(elementName).replace(/'/g, "''");
        try {
            const response = await axios.delete(`${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')/Elements('${elemEnc}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to delete element '${elementName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /** Sets one or more attribute values on an element (writes to the }ElementAttributes_<dim> cube). */
    public async updateElementAttributes(instanceName: string, dimensionName: string, hierarchyName: string, elementName: string, attributes: Record<string, string | number>): Promise<void> {
        const attrCube = '}ElementAttributes_' + dimensionName;
        const hier = hierarchyName || dimensionName;
        for (const [attr, val] of Object.entries(attributes)) {
            await this.writeCellByTuple(instanceName, attrCube, [
                { dimension: dimensionName, hierarchy: hier, element: elementName },
                { dimension: attrCube, hierarchy: attrCube, element: attr }
            ], val);
        }
    }

    /** Creates a cube over the given ordered dimensions. */
    public async createCube(instanceName: string, cubeName: string, dimensions: string[]): Promise<void> {
        const cfg = this.getConfig(instanceName);
        // @odata.bind values are JSON strings (not URL segments), so the dimension
        // name must be raw with only single quotes doubled — percent-encoding it
        // would make TM1 look for a dimension literally named e.g. 'My%20Dim'.
        const binds = dimensions.map(d => `Dimensions('${String(d).replace(/'/g, "''")}')`);
        try {
            const response = await axios.post(`${cfg.url}/api/v1/Cubes`,
                { Name: cubeName, 'Dimensions@odata.bind': binds },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to create cube '${cubeName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- CUBE VIEWER SUPPORT ---

    /**
     * Returns the initial members to show on a row/column axis for a dimension:
     * the top consolidations (highest level) for a real hierarchy, or the first
     * elements for a flat dimension. Used to seed the Cube Viewer grid.
     */
    public async getInitialMembers(instanceName: string, dimensionName: string, hierarchyName: string): Promise<{ Name: string; Type: number; Level: number }[]> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName);
        const hierEnc = encodeURIComponent(hierarchyName);
        const base = `${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')`;
        const levelCount = await this.getHierarchyLevelCount(instanceName, dimensionName, hierarchyName);
        try {
            let url: string;
            if (levelCount <= 1) {
                url = `${base}/Elements?$select=Name,Type,Level&$top=500`;
            } else {
                const maxLevel = levelCount - 1;
                url = `${base}/Elements?$select=Name,Type,Level&$filter=Level eq ${maxLevel}`;
            }
            const response = await axios.get(url, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return (response.data.value || []).map((e: any) => ({ Name: e.Name, Type: e.Type, Level: e.Level }));
        } catch (error: any) {
            throw new Error(`Failed to get initial members: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /** Builds a Name -> element Type map for a hierarchy (to detect consolidations in the Cube Viewer). */
    public async getElementTypeMap(instanceName: string, dimensionName: string, hierarchyName: string): Promise<Record<string, number>> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName);
        const hierEnc = encodeURIComponent(hierarchyName);
        const base = `${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')`;
        const map: Record<string, number> = {};
        try {
            const response = await axios.get(`${base}/Elements?$select=Name,Type&$top=100000`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000
            });
            this.updateCookieFromResponse(instanceName, response);
            for (const e of response.data.value || []) {
                // Normalize enum string -> number
                let t: number = e.Type;
                if (typeof e.Type === 'string') {
                    const s = e.Type.toLowerCase();
                    t = s === 'consolidated' ? 3 : (s === 'string' ? 2 : 1);
                }
                map[e.Name] = t;
            }
        } catch { /* best-effort */ }
        return map;
    }

    /** Builds a Name -> alias-value map for a hierarchy (for alias display in the Cube Viewer). */
    public async getElementAliasMap(instanceName: string, dimensionName: string, hierarchyName: string, alias: string): Promise<Record<string, string>> {        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName);
        const hierEnc = encodeURIComponent(hierarchyName);
        const base = `${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')`;
        const map: Record<string, string> = {};
        try {
            const response = await axios.get(`${base}/Elements?$select=Name,Attributes&$top=100000`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000
            });
            this.updateCookieFromResponse(instanceName, response);
            for (const e of response.data.value || []) {
                const v = e.Attributes && e.Attributes[alias];
                if (v != null && v !== '') map[e.Name] = v;
            }
        } catch { /* alias display is best-effort */ }
        return map;
    }

    /** Returns the direct children (components) of a consolidated element. */
    public async getElementChildren(instanceName: string, dimensionName: string, hierarchyName: string, elementName: string): Promise<{ Name: string; Type: number; Level: number }[]> {        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName);
        const hierEnc = encodeURIComponent(hierarchyName);
        const elEnc = encodeURIComponent(elementName).replace(/'/g, "''");
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')/Elements('${elEnc}')/Components?$select=Name,Type,Level`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            return (response.data.value || []).map((e: any) => ({ Name: e.Name, Type: e.Type, Level: e.Level }));
        } catch (error: any) {
            throw new Error(`Failed to get children of '${elementName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Saves the current Cube Viewer layout as a named MDX view on the server,
     * public or private. Creates it, or updates the MDX if it already exists.
     */
    public async saveView(instanceName: string, cubeName: string, viewName: string, mdx: string, isPrivate: boolean): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const cubeEnc = encodeURIComponent(cubeName);
        const collection = isPrivate ? 'PrivateViews' : 'Views';
        const collUrl = `${cfg.url}/api/v1/Cubes('${cubeEnc}')/${collection}`;
        const body: any = { '@odata.type': '#ibm.tm1.api.v1.MDXView', Name: viewName, MDX: mdx };
        try {
            await axios.post(collUrl, body, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
            });
        } catch (error: any) {
            const status = error.response?.status;
            if (status === 409 || status === 500 || status === 400) {
                try {
                    await axios.patch(`${collUrl}('${encodeURIComponent(viewName)}')`, { MDX: mdx }, {
                        httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000
                    });
                    return;
                } catch (patchError: any) {
                    throw new Error(`Failed to save view: ${patchError.response?.data?.error?.message || patchError.message}`);
                }
            }
            throw new Error(`Failed to save view: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /** Executes a saved cube view (native or MDX, public or private) and returns the cellset. */
    /**
     * Reads a native view's structure (which dimensions sit on Rows / Columns /
     * Titles and the subset behind each) so the Cube Viewer can lay it out
     * correctly even when the executed cellset comes back empty (e.g. zero
     * suppression hides every row). Returns null for MDX views / on failure so
     * the caller falls back to reconstructing from the cellset.
     */
    public async getViewStructure(instanceName: string, cubeName: string, viewName: string): Promise<any | null> {
        const cfg = this.getConfig(instanceName);
        const cubeEnc = encodeURIComponent(cubeName);
        const viewEnc = encodeURIComponent(viewName);
        const selSubset = `Subset($select=Name,Expression;$expand=Hierarchy($select=Name;$expand=Dimension($select=Name)),Elements($select=Name,Type,Level;$top=50000))`;
        const query = `$select=SuppressEmptyColumns,SuppressEmptyRows&$expand=Columns($expand=${selSubset}),Rows($expand=${selSubset}),Titles($expand=${selSubset},Selected($select=Name))`;
        for (const coll of ['Views', 'PrivateViews']) {
            try {
                const res = await axios.get(
                    `${cfg.url}/api/v1/Cubes('${cubeEnc}')/${coll}('${viewEnc}')?${query}`,
                    { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000 }
                );
                this.updateCookieFromResponse(instanceName, res);
                const data = res.data;
                // MDX views have no Rows/Columns/Titles selections.
                if (!data || (!data.Rows && !data.Columns && !data.Titles)) { return null; }
                const normSel = (s: any) => {
                    const sub = s.Subset || {};
                    const hier = sub.Hierarchy || {};
                    const dimension = (hier.Dimension && hier.Dimension.Name) || hier.Name || '';
                    const hierarchy = hier.Name || dimension;
                    const elements = (sub.Elements || []).map((e: any) => ({ name: e.Name, type: e.Type, level: e.Level }));
                    let subsetMdx = '';
                    if (dimension) {
                        if (sub.Name) { subsetMdx = `{TM1SubsetToSet([${dimension}].[${hierarchy}], "${sub.Name}")}`; }
                        else if (sub.Expression) { subsetMdx = sub.Expression; }
                    }
                    return { dimension, hierarchy, subsetName: sub.Name || '', subsetMdx, elements };
                };
                return {
                    columns: (data.Columns || []).map(normSel),
                    rows: (data.Rows || []).map(normSel),
                    titles: (data.Titles || []).map((t: any) => {
                        const base = normSel(t);
                        return { ...base, selected: (t.Selected && t.Selected.Name) || '' };
                    }),
                    suppressCols: !!data.SuppressEmptyColumns,
                    suppressRows: !!data.SuppressEmptyRows
                };
            } catch (error: any) {
                if (error.response?.status !== 404) { return null; }
            }
        }
        return null;
    }

    public async executeView(instanceName: string, cubeName: string, viewName: string, isPrivate: boolean = false): Promise<any> {
        const cfg = this.getConfig(instanceName);
        const cubeEnc = encodeURIComponent(cubeName);
        const viewEnc = encodeURIComponent(viewName);
        const expand = `$expand=Axes($expand=Hierarchies($select=Name;$expand=Dimension($select=Name)),Tuples($expand=Members($select=Name,Type,Level,UniqueName))),Cells($select=Ordinal,Value,FormattedValue,Updateable,Consolidated,RuleDerived)`;
        const collections = isPrivate ? ['PrivateViews', 'Views'] : ['Views', 'PrivateViews'];
        let lastErr: any;
        for (const coll of collections) {
            try {
                const response = await axios.post(
                    `${cfg.url}/api/v1/Cubes('${cubeEnc}')/${coll}('${viewEnc}')/tm1.Execute?${expand}`,
                    {},
                    { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 120000 }
                );
                this.updateCookieFromResponse(instanceName, response);
                return response.data;
            } catch (error: any) {
                lastErr = error;
                if (error.response?.status !== 404) break;
            }
        }
        throw new Error(`Failed to execute view '${viewName}': ${lastErr?.response?.data?.error?.message || lastErr?.message}`);
    }

    /** Executes an MDX statement and returns the full cellset (axes + cells) for the Cube Viewer. */
    public async executeMDXCube(instanceName: string, mdx: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.post(
                `${cfg.url}/api/v1/ExecuteMDX?$expand=Axes($expand=Hierarchies($select=Name;$expand=Dimension($select=Name)),Tuples($expand=Members($select=Name,Type,Level,UniqueName))),Cells($select=Ordinal,Value,FormattedValue,Updateable,Consolidated,RuleDerived)`,
                { MDX: mdx },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 120000 }
            );
            this.updateCookieFromResponse(instanceName, response);
            return response.data;
        } catch (error: any) {
            throw new Error(`MDX execution failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Writes a single value into a cube cell using the proven `tm1.Update`
     * action with an explicit element tuple (one element per cube dimension).
     */
    public async writeCellByTuple(instanceName: string, cubeName: string, tuple: { dimension: string; hierarchy: string; element: string }[], value: string | number): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const enc = (s: string) => encodeURIComponent(s).replace(/'/g, "''");
        const binds = tuple.map(t =>
            `Dimensions('${enc(t.dimension)}')/Hierarchies('${enc(t.hierarchy)}')/Elements('${enc(t.element)}')`);
        const body: any = {
            Cells: [{ 'Tuple@odata.bind': binds }],
            Value: String(value)
        };
        try {
            await axios.post(
                `${cfg.url}/api/v1/Cubes('${encodeURIComponent(cubeName)}')/tm1.Update`,
                body,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
        } catch (error: any) {
            throw new Error(`${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Writes a single value into a cube cell. `cellMdx` must be an MDX statement
     * that resolves to exactly one cell (all dimensions pinned). The value is
     * written to Cell ordinal 0 of the resulting cellset.
     */
    public async writeCellByMDX(instanceName: string, cellMdx: string, value: string | number): Promise<void> {
        const cfg = this.getConfig(instanceName);
        let cellsetId: string | undefined;
        try {
            const createResponse = await axios.post(
                `${cfg.url}/api/v1/ExecuteMDX`,
                { MDX: cellMdx },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, createResponse);
            cellsetId = createResponse.data.ID;
            await axios.patch(
                `${cfg.url}/api/v1/Cellsets('${cellsetId}')/Cells(0)`,
                { Value: value },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
        } catch (error: any) {
            throw new Error(`Cell write failed: ${error.response?.data?.error?.message || error.message}`);
        } finally {
            if (cellsetId) {
                axios.delete(`${cfg.url}/api/v1/Cellsets('${cellsetId}')`, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 10000
                }).catch(() => { });
            }
        }
    }

    /**
     * Proportionally spreads a value from a single consolidated cell to its
     * updateable leaf cells through the TM1 REST cellset update action.
     */
    public async spreadCellByMDX(instanceName: string, cellMdx: string, value: string | number): Promise<void> {
        const cfg = this.getConfig(instanceName);
        let cellsetId: string | undefined;
        try {
            const createResponse = await axios.post(
                `${cfg.url}/api/v1/ExecuteMDX`,
                { MDX: cellMdx },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, createResponse);
            cellsetId = createResponse.data.ID;
            await axios.post(
                `${cfg.url}/api/v1/Cellsets('${cellsetId}')/tm1.Update`,
                { BeginOrdinal: 0, Value: `P<>${value}` },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
        } catch (error: any) {
            throw new Error(`Cell spread failed: ${error.response?.data?.error?.message || error.message}`);
        } finally {
            if (cellsetId) {
                axios.delete(`${cfg.url}/api/v1/Cellsets('${cellsetId}')`, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 10000
                }).catch(() => { });
            }
        }
    }

    // --- DEPLOYMENT: DIMENSIONS & CUBE DATA (issue #10) ---

    /**
     * Reads a dimension's full structure for deployment: each hierarchy's
     * elements (with type), consolidation edges and element-attribute
     * definitions, plus the attribute values (read in bulk from the
     * `}ElementAttributes_<dim>` control cube). The auto-managed `Leaves`
     * hierarchy is skipped.
     */
    public async getDimensionForDeploy(instanceName: string, dimensionName: string): Promise<{
        name: string;
        hierarchies: {
            name: string;
            elements: { name: string; type: string }[];
            edges: { parent: string; child: string; weight: number }[];
            attributes: { name: string; type: string }[];
        }[];
        attributeValues: { element: string; attribute: string; value: string | number }[];
    }> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName).replace(/'/g, "''");
        const url = `${cfg.url}/api/v1/Dimensions('${dimEnc}')?$expand=Hierarchies($expand=Elements($select=Name,Type),Edges($select=ParentName,ComponentName,Weight),ElementAttributes($select=Name,Type))`;
        let data: any;
        try {
            const resp = await axios.get(url, { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 120000 });
            this.updateCookieFromResponse(instanceName, resp);
            data = resp.data;
        } catch (error: any) {
            throw new Error(`Failed to read dimension '${dimensionName}': ${error.response?.data?.error?.message || error.message}`);
        }
        const hierarchies: any[] = [];
        for (const h of (data.Hierarchies || [])) {
            if (String(h.Name).toLowerCase() === 'leaves') { continue; }
            const elements = (h.Elements || []).map((e: any) => ({ name: e.Name, type: this.normElemType(String(e.Type)) }));
            const edges = (h.Edges || []).map((e: any) => ({ parent: e.ParentName, child: e.ComponentName, weight: e.Weight == null ? 1 : e.Weight }));
            const attributes = (h.ElementAttributes || []).map((a: any) => ({ name: a.Name, type: String(a.Type) }));
            hierarchies.push({ name: h.Name, elements, edges, attributes });
        }
        // Read attribute values in bulk from the control cube (reliable + fast).
        const attributeValues = await this._readAttributeValues(instanceName, dimensionName);
        return { name: data.Name || dimensionName, hierarchies, attributeValues };
    }

    /** Reads all element attribute values of a dimension from its `}ElementAttributes_<dim>` control cube. */
    private async _readAttributeValues(instanceName: string, dimensionName: string): Promise<{ element: string; attribute: string; value: string | number }[]> {
        const attrCube = '}ElementAttributes_' + dimensionName;
        let cells: { tuple: { dimension: string; hierarchy: string; element: string }[]; value: string | number }[] = [];
        try { cells = (await this.readCubeCells(instanceName, attrCube, { leavesOnly: false })).cells; } catch { return []; }
        const out: { element: string; attribute: string; value: string | number }[] = [];
        for (const c of cells) {
            // One tuple member is the dimension's element, the other the attribute.
            const elemM = c.tuple.find(t => t.dimension?.toLowerCase() === dimensionName.toLowerCase());
            const attrM = c.tuple.find(t => t.dimension?.toLowerCase() === attrCube.toLowerCase());
            if (elemM && attrM) { out.push({ element: elemM.element, attribute: attrM.element, value: c.value }); }
        }
        return out;
    }

    /** Creates an element attribute on a hierarchy (idempotent — caller ignores "already exists"). */
    public async addElementAttribute(instanceName: string, dimensionName: string, hierarchyName: string, attributeName: string, attributeType: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName).replace(/'/g, "''");
        const hierEnc = encodeURIComponent(hierarchyName || dimensionName).replace(/'/g, "''");
        const type = /^a/i.test(attributeType) ? 'Alias' : /^n/i.test(attributeType) ? 'Numeric' : 'String';
        const resp = await axios.post(`${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')/ElementAttributes`,
            { Name: attributeName, Type: type },
            { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
        this.updateCookieFromResponse(instanceName, resp);
    }

    /**
     * Deploys a dimension additively. A brand-new dimension is created in a
     * single POST with all hierarchies/elements/edges inline (fast). An existing
     * dimension is updated by adding only the elements/edges it doesn't have yet
     * (so a re-deploy is quick and never fails on "already exists"). Element
     * attributes and their values are applied additively. Nothing is removed.
     */
    public async deployDimension(instanceName: string, def: {
        name: string;
        hierarchies: { name: string; elements: { name: string; type: string }[]; edges: { parent: string; child: string; weight: number }[]; attributes: { name: string; type: string }[] }[];
        attributeValues?: { element: string; attribute: string; value: string | number }[];
    }): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const dimEncQ = encodeURIComponent(def.name).replace(/'/g, "''");

        // Fresh existence check (the cached getDimensionNames can be stale right
        // after a create in the same deploy batch).
        let dimExists = false;
        try {
            const chk = await axios.get(`${cfg.url}/api/v1/Dimensions('${dimEncQ}')?$select=Name`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000, validateStatus: s => s === 200 || s === 404 });
            dimExists = chk.status === 200;
        } catch { dimExists = false; }

        if (!dimExists) {
            // One-shot create: POST the dimension with every hierarchy's elements
            // and edges inline — one request instead of thousands.
            const body = {
                Name: def.name,
                Hierarchies: def.hierarchies.map(h => ({
                    Name: h.name,
                    Elements: h.elements.map(e => ({ Name: e.name, Type: this.normElemType(e.type) })),
                    Edges: h.edges.map(e => ({ ParentName: e.parent, ComponentName: e.child, Weight: e.weight == null ? 1 : e.weight }))
                }))
            };
            try {
                const resp = await axios.post(`${cfg.url}/api/v1/Dimensions`, body,
                    { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 120000 });
                this.updateCookieFromResponse(instanceName, resp);
                this.dimensionCache.delete(instanceName);
            } catch (error: any) {
                // Fall back to per-hierarchy upsert if the bulk create is rejected.
                if (error.response?.status !== 409) {
                    throw new Error(`Failed to create dimension '${def.name}': ${error.response?.data?.error?.message || error.message}`);
                }
                dimExists = true;
            }
        }

        for (const h of def.hierarchies) {
            if (dimExists) {
                try { await this.createHierarchy(instanceName, def.name, h.name); } catch { /* hierarchy already exists */ }
                // Add only what the target is missing (fast re-deploy, no "exists" errors).
                const current = await this._getHierarchyElementsEdges(instanceName, def.name, h.name);
                const haveEl = new Set(current.elements.map(e => e.toLowerCase()));
                const missingEl = h.elements.filter(e => !haveEl.has(e.name.toLowerCase()));
                if (missingEl.length) { try { await this.addElements(instanceName, def.name, h.name, missingEl); } catch { /* ignore */ } }
                const haveEdge = new Set(current.edges.map(e => (e.parent + '\u0000' + e.child).toLowerCase()));
                const missingEdge = h.edges.filter(e => !haveEdge.has((e.parent + '\u0000' + e.child).toLowerCase()));
                if (missingEdge.length) { try { await this.addEdges(instanceName, def.name, h.name, missingEdge); } catch { /* ignore */ } }
            }
            for (const a of h.attributes) {
                try { await this.addElementAttribute(instanceName, def.name, h.name, a.name, a.type); } catch { /* attribute already exists */ }
            }
        }

        // Write all attribute values in one bulk pass via the control cube
        // (}ElementAttributes_<dim>), which now exists because the definitions
        // above were created.
        const attrValues = def.attributeValues || [];
        if (attrValues.length) {
            const attrCube = '}ElementAttributes_' + def.name;
            const cells = attrValues.map(av => ({
                tuple: [
                    { dimension: def.name, hierarchy: def.name, element: av.element },
                    { dimension: attrCube, hierarchy: attrCube, element: av.attribute }
                ],
                value: av.value
            }));
            try { await this.writeCellsBulk(instanceName, attrCube, cells); } catch { /* best-effort */ }
        }
    }

    /** Reads a target hierarchy's current element names and edges (for additive updates). */
    private async _getHierarchyElementsEdges(instanceName: string, dimensionName: string, hierarchyName: string): Promise<{ elements: string[]; edges: { parent: string; child: string }[] }> {
        const cfg = this.getConfig(instanceName);
        const dimEnc = encodeURIComponent(dimensionName).replace(/'/g, "''");
        const hierEnc = encodeURIComponent(hierarchyName || dimensionName).replace(/'/g, "''");
        try {
            const resp = await axios.get(`${cfg.url}/api/v1/Dimensions('${dimEnc}')/Hierarchies('${hierEnc}')?$expand=Elements($select=Name),Edges($select=ParentName,ComponentName)`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 120000 });
            this.updateCookieFromResponse(instanceName, resp);
            const d = resp.data;
            return {
                elements: (d.Elements || []).map((e: any) => e.Name),
                edges: (d.Edges || []).map((e: any) => ({ parent: e.ParentName, child: e.ComponentName }))
            };
        } catch { return { elements: [], edges: [] }; }
    }

    /** Creates a cube over the given dimensions if it doesn't exist yet. Returns true if created. */
    public async deployCubeStructure(instanceName: string, cubeName: string, dimensions: string[]): Promise<boolean> {
        const existing = await this.getCubes(instanceName, 'all');
        const exists = existing.some(c => c.Name.toLowerCase() === cubeName.toLowerCase());
        if (!exists) { await this.createCube(instanceName, cubeName, dimensions); return true; }
        return false;
    }

    /**
     * Reads a cube's populated cells into explicit tuples. By default only leaf,
     * writeable, non rule-derived cells are returned (for data copy). Pass
     * `leavesOnly:false` to include every element (used for the element-attribute
     * control cube, whose values live on all elements).
     */
    public async readCubeCells(instanceName: string, cubeName: string, opts?: { leavesOnly?: boolean }): Promise<{ cells: { tuple: { dimension: string; hierarchy: string; element: string }[]; value: string | number }[]; stats: { total: number; written: number; skippedCons: number; skippedRule: number; skippedEmpty: number } }> {
        const leavesOnly = opts?.leavesOnly !== false;
        const empty = { cells: [] as any[], stats: { total: 0, written: 0, skippedCons: 0, skippedRule: 0, skippedEmpty: 0 } };
        let dims: string[] = [];
        try { dims = await this.getCubeDimensionNames(instanceName, cubeName); } catch { return empty; }
        if (!dims.length) { return empty; }
        const setFor = (d: string) => `{TM1SUBSETALL([${d}])}`;
        const colSet = setFor(dims[0]);
        let mdx: string;
        if (dims.length > 1) {
            let rowSet = setFor(dims[1]);
            for (let i = 2; i < dims.length; i++) { rowSet = `CROSSJOIN(${rowSet},${setFor(dims[i])})`; }
            mdx = `SELECT NON EMPTY ${colSet} ON COLUMNS, NON EMPTY ${rowSet} ON ROWS FROM [${cubeName}]`;
        } else {
            mdx = `SELECT NON EMPTY ${colSet} ON COLUMNS FROM [${cubeName}]`;
        }
        const cellset = await this.executeMDXCube(instanceName, mdx);
        const axes = cellset.Axes || [];
        const colTuples = axes[0]?.Tuples || [];
        const rowTuples = axes[1]?.Tuples || [];
        const colHiers = axes[0]?.Hierarchies || [];
        const rowHiers = axes[1]?.Hierarchies || [];
        const card0 = colTuples.length || 1;
        const cells = cellset.Cells || [];
        // Reliably identify consolidated elements by fetching each axis
        // hierarchy's real element types — the cellset member Type/Level and the
        // cell Consolidated flag can't be trusted across TM1 versions, and even a
        // single consolidated element fails the whole bulk write
        // (CubeCellWriteStatusElementIsConsolidated).
        const consByKey: Record<string, Set<string>> = {};
        if (leavesOnly) {
            const hiers = [...colHiers, ...rowHiers];
            for (const h of hiers) {
                const dim = h?.Dimension?.Name || h?.Name;
                const hier = h?.Name || dim;
                const key = (dim + '|' + hier).toLowerCase();
                if (!dim || consByKey[key]) { continue; }
                const typeMap = await this.getElementTypeMap(instanceName, dim, hier);
                const set = new Set<string>();
                for (const [n, t] of Object.entries(typeMap)) { if (Number(t) === 3) { set.add(String(n).toLowerCase()); } }
                consByKey[key] = set;
            }
        }
        const isConsMember = (dim: string, hier: string, el: string) => {
            const set = consByKey[(dim + '|' + hier).toLowerCase()];
            return set ? set.has(String(el).toLowerCase()) : false;
        };
        const isTrue = (x: any) => x === true || x === 'true' || x === 1;
        const out: { tuple: { dimension: string; hierarchy: string; element: string }[]; value: string | number }[] = [];
        const stats = { total: cells.length, written: 0, skippedCons: 0, skippedRule: 0, skippedEmpty: 0 };
        for (let o = 0; o < cells.length; o++) {
            const c = cells[o];
            const v = c.Value;
            if (v === null || v === undefined || v === '') { stats.skippedEmpty++; continue; }
            if (isTrue(c.RuleDerived)) { stats.skippedRule++; continue; }
            const colIdx = o % card0;
            const rowIdx = Math.floor(o / card0);
            const tuple: { dimension: string; hierarchy: string; element: string }[] = [];
            let consolidated = false;
            const ct = colTuples[colIdx]?.Members || [];
            for (let h = 0; h < ct.length; h++) {
                const dim = colHiers[h]?.Dimension?.Name || colHiers[h]?.Name;
                const hier = colHiers[h]?.Name;
                if (leavesOnly && isConsMember(dim, hier, ct[h].Name)) { consolidated = true; }
                tuple.push({ dimension: dim, hierarchy: hier, element: ct[h].Name });
            }
            if (dims.length > 1) {
                const rt = rowTuples[rowIdx]?.Members || [];
                for (let h = 0; h < rt.length; h++) {
                    const dim = rowHiers[h]?.Dimension?.Name || rowHiers[h]?.Name;
                    const hier = rowHiers[h]?.Name;
                    if (leavesOnly && isConsMember(dim, hier, rt[h].Name)) { consolidated = true; }
                    tuple.push({ dimension: dim, hierarchy: hier, element: rt[h].Name });
                }
            }
            if (consolidated) { stats.skippedCons++; continue; }
            out.push({ tuple, value: v });
        }
        stats.written = out.length;
        return { cells: out, stats };
    }

    /**
     * Writes many cells in bulk via the cellset-PATCH API (tm1py's approach):
     * one ExecuteMDX creates a cellset over the explicit tuples, then a single
     * PATCH sets all values. Chunked to keep each request reasonable. Far faster
     * than one request per cell.
     */
    public async writeCellsBulk(instanceName: string, cubeName: string, cells: { tuple: { dimension: string; hierarchy: string; element: string }[]; value: string | number }[]): Promise<{ written: number; failed: number; error?: string }> {
        if (!cells.length) { return { written: 0, failed: 0 }; }
        const cfg = this.getConfig(instanceName);
        const esc = (s: string) => String(s).replace(/\]/g, ']]'); // MDX bracket escape
        const CHUNK = 5000;
        let written = 0, failed = 0;
        let firstError = '';
        for (let start = 0; start < cells.length; start += CHUNK) {
            const chunk = cells.slice(start, start + CHUNK);
            const tuples = chunk.map(c => '(' + c.tuple.map(t => `[${esc(t.dimension)}].[${esc(t.hierarchy)}].[${esc(t.element)}]`).join(',') + ')').join(',');
            const mdx = `SELECT {${tuples}} ON 0 FROM [${esc(cubeName)}]`;
            let cellsetId: string | undefined;
            let stage = 'ExecuteMDX';
            try {
                const cr = await axios.post(`${cfg.url}/api/v1/ExecuteMDX`, { MDX: mdx },
                    { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 180000 });
                this.updateCookieFromResponse(instanceName, cr);
                cellsetId = cr.data.ID;
                stage = 'PATCH';
                const updates = chunk.map((c, i) => ({ Ordinal: i, Value: c.value }));
                await axios.patch(`${cfg.url}/api/v1/Cellsets('${cellsetId}')/Cells`, updates,
                    { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 180000 });
                written += chunk.length;
            } catch (err: any) {
                failed += chunk.length;
                if (!firstError) { firstError = `${stage}: ${err.response?.data?.error?.message || err.message}`; }
            } finally {
                if (cellsetId) {
                    axios.delete(`${cfg.url}/api/v1/Cellsets('${cellsetId}')`,
                        { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }).catch(() => { });
                }
            }
        }
        return { written, failed, error: firstError };
    }

    /**
     * Copies a cube's populated leaf data from one connected instance to another
     * in bulk (read once, write in large cellset batches).
     */
    public async copyCubeData(sourceInstance: string, targetInstance: string, cubeName: string): Promise<{ written: number; skipped: number; failed: number; detail: string }> {
        const { cells, stats } = await this.readCubeCells(sourceInstance, cubeName, { leavesOnly: true });
        if (!cells.length) {
            let detail: string;
            if (stats.skippedRule > 0 && stats.skippedRule >= (stats.total - stats.skippedCons - stats.skippedEmpty)) {
                detail = `no stored input values — all ${stats.skippedRule} populated leaf cell(s) are rule-calculated, which the cube rule reproduces on the target (nothing to copy)`;
            } else {
                detail = `no writable input cells (of ${stats.total}: ${stats.skippedRule} rule-calculated, ${stats.skippedCons} consolidated, ${stats.skippedEmpty} empty)`;
            }
            return { written: 0, skipped: stats.total, failed: 0, detail };
        }
        const res = await this.writeCellsBulk(targetInstance, cubeName, cells);
        return { written: res.written, skipped: 0, failed: res.failed, detail: res.failed ? `${cells.length} read, write failed — ${res.error || 'unknown error'}` : `${cells.length} writable cell(s) found` };
    }

    // --- DEPLOYMENT: VIEWS & SUBSETS (issue #10, phase 2) ---

    /** Dimensions of a cube and whether it has a rule — used to suggest deployment dependencies. */
    public async getCubeDependencies(instanceName: string, cubeName: string): Promise<{ dimensions: string[]; hasRules: boolean }> {
        const cfg = this.getConfig(instanceName);
        const enc = encodeURIComponent(cubeName.replace(/'/g, "''"));
        try {
            const resp = await axios.get(`${cfg.url}/api/v1/Cubes('${enc}')?$select=Name,Rules&$expand=Dimensions($select=Name)`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
            this.updateCookieFromResponse(instanceName, resp);
            return {
                dimensions: (resp.data.Dimensions || []).map((d: any) => d.Name),
                hasRules: !!(resp.data.Rules && String(resp.data.Rules).trim())
            };
        } catch (error: any) {
            throw new Error(`Failed to read dependencies of cube '${cubeName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /** Lists all public views as "Cube : View" strings via a single expanded query. */
    public async getAllViewsForDeploy(instanceName: string): Promise<string[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const resp = await axios.get(`${cfg.url}/api/v1/Cubes?$select=Name&$expand=Views($select=Name)`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000 });
            this.updateCookieFromResponse(instanceName, resp);
            const out: string[] = [];
            for (const c of (resp.data.value || [])) {
                for (const v of (c.Views || [])) { out.push(`${c.Name} : ${v.Name}`); }
            }
            return out.sort((a, b) => a.localeCompare(b));
        } catch (error: any) {
            throw new Error(`Failed to list views: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /** Lists all public subsets as "Dimension : Subset" strings (hierarchy == dimension) via one query. */
    public async getAllSubsetsForDeploy(instanceName: string): Promise<string[]> {
        const cfg = this.getConfig(instanceName);
        try {
            const resp = await axios.get(`${cfg.url}/api/v1/Dimensions?$select=Name&$expand=Hierarchies($select=Name;$expand=Subsets($select=Name))`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000 });
            this.updateCookieFromResponse(instanceName, resp);
            const out: string[] = [];
            for (const d of (resp.data.value || [])) {
                for (const h of (d.Hierarchies || [])) {
                    if (String(h.Name).toLowerCase() !== String(d.Name).toLowerCase()) { continue; }
                    for (const s of (h.Subsets || [])) { out.push(`${d.Name} : ${s.Name}`); }
                }
            }
            return out.sort((a, b) => a.localeCompare(b));
        } catch (error: any) {
            throw new Error(`Failed to list subsets: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    /**
     * Reads a view and returns a POST-ready body for the target. MDX views are
     * trivial; native views are reconstructed with their axis/title subset binds
     * (named subsets by reference, anonymous subsets inline).
     */
    public async getViewForDeploy(instanceName: string, cubeName: string, viewName: string): Promise<{ isMdx: boolean; body: any }> {
        const cfg = this.getConfig(instanceName);
        const enc = (s: string) => encodeURIComponent(s).replace(/'/g, "''");
        // Columns/Rows/Titles are complex-type properties on the NativeView
        // derived type, so nested navigation must use the type-cast path syntax
        // (tm1.NativeView/Columns/Subset) — NOT Columns($expand=Subset), which
        // TM1 rejects with "Expecting '/' after property of complex type".
        const subOpts = `$select=Name,Alias,Expression;$expand=Hierarchy($select=Name;$expand=Dimension($select=Name)),Elements($select=Name)`;
        const expand = `$expand=tm1.NativeView/Columns/Subset(${subOpts}),` +
            `tm1.NativeView/Rows/Subset(${subOpts}),` +
            `tm1.NativeView/Titles/Subset(${subOpts}),` +
            `tm1.NativeView/Titles/Selected($select=Name)`;
        let data: any;
        try {
            const resp = await axios.get(`${cfg.url}/api/v1/Cubes('${enc(cubeName)}')/Views('${enc(viewName)}')?${expand}`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000 });
            this.updateCookieFromResponse(instanceName, resp);
            data = resp.data;
        } catch (error: any) {
            throw new Error(`Failed to read view '${viewName}': ${error.response?.data?.error?.message || error.message}`);
        }
        const odataType = String(data['@odata.type'] || '');
        if (/MDXView/i.test(odataType) || (data.MDX && !data.Columns)) {
            return { isMdx: true, body: { '@odata.type': '#ibm.tm1.api.v1.MDXView', Name: viewName, MDX: data.MDX } };
        }
        // @odata.bind values are JSON strings parsed by TM1 as OData paths — the
        // names must be RAW (only single quotes doubled). Percent-encoding here
        // makes TM1 look for e.g. a subset literally named 'All%20Members'.
        const bind = (s: string) => String(s).replace(/'/g, "''");
        const hierUrl = (dim: string, hier: string) => `Dimensions('${bind(dim)}')/Hierarchies('${bind(hier)}')`;
        const elemUrl = (dim: string, hier: string, el: string) => `${hierUrl(dim, hier)}/Elements('${bind(el)}')`;
        // Inline every axis subset as an anonymous subset (its expression for
        // dynamic, its elements for static) instead of referencing a named
        // subset. This makes the deployed view self-contained — it no longer
        // fails when a named subset it points to isn't present on the target
        // (only the dimensions/elements it uses need to exist).
        const buildSelection = (sel: any) => {
            const sub = sel.Subset || {};
            const hier = sub.Hierarchy || {};
            const dimName = hier.Dimension?.Name || hier.Name || '';
            const hierName = hier.Name || dimName;
            const anon: any = { 'Hierarchy@odata.bind': hierUrl(dimName, hierName) };
            if (sub.Alias) { anon.Alias = sub.Alias; }
            if (sub.Expression) { anon.Expression = sub.Expression; }
            else { anon['Elements@odata.bind'] = (sub.Elements || []).map((e: any) => elemUrl(dimName, hierName, e.Name)); }
            const out: any = { Subset: anon };
            return { out, dimName, hierName };
        };
        const columns = (data.Columns || []).map((c: any) => buildSelection(c).out);
        const rows = (data.Rows || []).map((r: any) => buildSelection(r).out);
        const titles = (data.Titles || []).map((t: any) => {
            const b = buildSelection(t);
            if (t.Selected?.Name) { b.out['Selected@odata.bind'] = elemUrl(b.dimName, b.hierName, t.Selected.Name); }
            return b.out;
        });
        const body = {
            '@odata.type': 'ibm.tm1.api.v1.NativeView',
            Name: viewName,
            Columns: columns,
            Rows: rows,
            Titles: titles,
            SuppressEmptyColumns: !!data.SuppressEmptyColumns,
            SuppressEmptyRows: !!data.SuppressEmptyRows,
            FormatString: data.FormatString || '0.#########'
        };
        return { isMdx: false, body };
    }

    /** Deploys a view: deletes any existing target view of that name, then creates it. */
    public async deployView(instanceName: string, cubeName: string, viewName: string, body: any): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const cubeEnc = encodeURIComponent(cubeName);
        try {
            await axios.delete(`${cfg.url}/api/v1/Cubes('${cubeEnc}')/Views('${encodeURIComponent(viewName)}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 });
        } catch { /* view not present on target */ }
        try {
            const resp = await axios.post(`${cfg.url}/api/v1/Cubes('${cubeEnc}')/Views`, body,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
            this.updateCookieFromResponse(instanceName, resp);
        } catch (error: any) {
            throw new Error(`Failed to create view '${viewName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- DEPLOYMENT: APPLICATIONS (issue #10, phase 3) ---

    /** Extracts the short type name from an application entry's @odata.type (e.g. "CubeReference", "Folder"). */
    private _appType(odataType: string): string {
        return String(odataType || '').replace(/^#/, '').split('.').pop() || '';
    }

    /** Recursively lists the public Applications tree as "Folder/Sub/Name" path strings. */
    public async getAllApplicationsForDeploy(instanceName: string): Promise<string[]> {
        const cfg = this.getConfig(instanceName);
        const encSeg = (s: string) => encodeURIComponent(s).replace(/'/g, "''");
        const out: string[] = [];
        const walk = async (urlBase: string, prefix: string): Promise<void> => {
            let data: any;
            try {
                const resp = await axios.get(`${cfg.url}/api/v1/${urlBase}/Contents?$select=Name`,
                    { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000 });
                data = resp.data;
            } catch { return; }
            for (const item of (data.value || [])) {
                const p = prefix ? `${prefix}/${item.Name}` : item.Name;
                out.push(p);
                if (this._appType(item['@odata.type']) === 'Folder') {
                    await walk(`${urlBase}/Contents('${encSeg(item.Name)}')`, p);
                }
            }
        };
        await walk(`Contents('Applications')`, '');
        return out.sort((a, b) => a.localeCompare(b));
    }

    /** Ensures each folder in the path exists in the target Applications tree (idempotent). */
    private async _ensureAppFolders(instanceName: string, folders: string[]): Promise<void> {
        const cfg = this.getConfig(instanceName);
        const encSeg = (s: string) => encodeURIComponent(s).replace(/'/g, "''");
        let base = `Contents('Applications')`;
        for (const f of folders) {
            try {
                await axios.post(`${cfg.url}/api/v1/${base}/Contents`,
                    { '@odata.type': 'ibm.tm1.api.v1.Folder', Name: f },
                    { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 });
            } catch { /* folder already exists */ }
            base = `${base}/Contents('${encSeg(f)}')`;
        }
    }

    /**
     * Deploys one application entry (reference, folder, link or document) from a
     * source to a target instance, recreating any parent folders. Reference
     * targets (cube, view, dimension, subset, process, chore) must already exist
     * on the target. The entry name is used verbatim (keeping any v11 suffix).
     */
    public async deployApplication(sourceInstance: string, targetInstance: string, appPath: string): Promise<void> {
        const srcCfg = this.getConfig(sourceInstance);
        const tgtCfg = this.getConfig(targetInstance);
        const encSeg = (s: string) => encodeURIComponent(s).replace(/'/g, "''");
        const segs = appPath.split('/');
        const name = segs[segs.length - 1];
        const folders = segs.slice(0, -1);
        const folderUrl = `Contents('Applications')` + folders.map(f => `/Contents('${encSeg(f)}')`).join('');
        const itemUrl = `${folderUrl}/Contents('${encSeg(name)}')`;
        const parentContents = `${folderUrl}/Contents`;

        let meta: any;
        try {
            const r = await axios.get(`${srcCfg.url}/api/v1/${itemUrl}`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(sourceInstance), timeout: 30000 });
            meta = r.data;
        } catch (e: any) {
            throw new Error(`Failed to read application '${appPath}': ${e.response?.data?.error?.message || e.message}`);
        }
        const type = this._appType(meta['@odata.type']);

        await this._ensureAppFolders(targetInstance, folders);
        try {
            await axios.delete(`${tgtCfg.url}/api/v1/${itemUrl}`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(targetInstance), timeout: 15000 });
        } catch { /* not present on target */ }

        const post = async (body: any) => {
            await axios.post(`${tgtCfg.url}/api/v1/${parentContents}`, body,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(targetInstance), timeout: 30000 });
        };

        if (type === 'Folder') { await post({ '@odata.type': 'ibm.tm1.api.v1.Folder', Name: name }); return; }

        if (type === 'Document') {
            const contentResp = await axios.get(`${srcCfg.url}/api/v1/${itemUrl}/Document/Content`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(sourceInstance), timeout: 120000, responseType: 'arraybuffer' });
            await post({ '@odata.type': 'ibm.tm1.api.v1.Document', Name: name });
            await axios.put(`${tgtCfg.url}/api/v1/${itemUrl}/Document/Content`, Buffer.from(contentResp.data),
                { httpsAgent: this.httpsAgent, headers: { ...this.getHeaders(targetInstance), 'Content-Type': 'application/octet-stream' }, timeout: 120000 });
            return;
        }

        if (type === 'Link') {
            const r = await axios.get(`${srcCfg.url}/api/v1/${itemUrl}?$expand=*`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(sourceInstance), timeout: 30000 });
            await post({ '@odata.type': 'ibm.tm1.api.v1.Link', Name: name, URL: r.data.URL });
            return;
        }

        const refExpand: Record<string, string> = {
            CubeReference: 'Cube($select=Name)',
            ViewReference: 'View($select=Name;$expand=Cube($select=Name))',
            DimensionReference: 'Dimension($select=Name)',
            SubsetReference: 'Subset($select=Name;$expand=Hierarchy($select=Name;$expand=Dimension($select=Name)))',
            ProcessReference: 'Process($select=Name)',
            ChoreReference: 'Chore($select=Name)'
        };
        const ex = refExpand[type];
        if (!ex) { throw new Error(`Unsupported application type '${type}' for '${appPath}'.`); }
        const r = await axios.get(`${srcCfg.url}/api/v1/${itemUrl}?$expand=${ex}`,
            { httpsAgent: this.httpsAgent, headers: this.getHeaders(sourceInstance), timeout: 30000 });
        const d = r.data;
        const body: any = { '@odata.type': `ibm.tm1.api.v1.${type}`, Name: name };
        // @odata.bind values are raw OData paths (quotes doubled, no percent-encoding).
        const bind = (s: string) => String(s).replace(/'/g, "''");
        if (type === 'CubeReference') { body['Cube@odata.bind'] = `Cubes('${bind(d.Cube.Name)}')`; }
        else if (type === 'ViewReference') { body['View@odata.bind'] = `Cubes('${bind(d.View.Cube.Name)}')/Views('${bind(d.View.Name)}')`; }
        else if (type === 'DimensionReference') { body['Dimension@odata.bind'] = `Dimensions('${bind(d.Dimension.Name)}')`; }
        else if (type === 'SubsetReference') { const h = d.Subset.Hierarchy; body['Subset@odata.bind'] = `Dimensions('${bind(h.Dimension.Name)}')/Hierarchies('${bind(h.Name)}')/Subsets('${bind(d.Subset.Name)}')`; }
        else if (type === 'ProcessReference') { body['Process@odata.bind'] = `Processes('${bind(d.Process.Name)}')`; }
        else if (type === 'ChoreReference') { body['Chore@odata.bind'] = `Chores('${bind(d.Chore.Name)}')`; }
        await post(body);
    }

    // --- V12 TENANT ---

    public async getDatabasesFromTenant(tenantUrl: string, authHeader: string): Promise<{ Name: string; Status: string }[]> {
        try {
            const url = tenantUrl.replace(/\/+$/, '');
            const response = await axios.get(`${url}/api/v1/Databases`, {
                httpsAgent: this.httpsAgent,
                headers: { 'Accept': 'application/json', 'Authorization': authHeader },
                timeout: 30000
            });
            return (response.data.value || []).map((db: any) => ({
                Name: db.Name || db.name,
                Status: db.Status || db.status || 'Unknown'
            }));
        } catch (error: any) {
            throw new Error(`Failed to get databases from tenant: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async connectToTenantDatabase(instanceName: string, tenantUrl: string, databaseName: string, authHeader: string): Promise<void> {
        const url = `${tenantUrl.replace(/\/+$/, '')}/api/v1/Databases('${encodeURIComponent(databaseName)}')`;
        try {
            const response = await axios.get(`${url}/api/v1/ActiveUser`, {
                httpsAgent: this.httpsAgent,
                headers: { 'Accept': 'application/json', 'Authorization': authHeader },
                timeout: 15000
            });
            const cookie = this.extractCookie(response);
            this.connections.set(instanceName, {
                url: url,
                authHeader: authHeader,
                cookie: cookie,
                connected: true
            });
        } catch (error: any) {
            throw new Error(`Failed to connect to database '${databaseName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    private extractCookie(response: any): string {
        const setCookies = response.headers['set-cookie'];
        if (setCookies) {
            for (const c of setCookies) {
                if (c.includes('TM1SessionId')) return c.split(';')[0];
            }
        }
        return '';
    }

    // --- PAW OAUTH ---

    /** Normalizes a PAW base URL down to the bare host (strips trailing slashes and any /api/... suffix). */
    public normalizePawHost(url: string): string {
        return (url || '').trim().replace(/\/+$/, '').replace(/\/api\/.*$/i, '').replace(/\/+$/, '');
    }

    /** Builds the PAW-routed TM1 REST base URL for a given server/database. */
    public buildPawTm1Base(pawHost: string, serverName: string): string {
        return `${this.normalizePawHost(pawHost)}/api/v1/tm1/${encodeURIComponent(serverName)}/api/v1`;
    }

    /**
     * Executes an authenticated PAW-specific REST request. The caller supplies
     * the OAuth header so token storage stays inside OAuthSessionManager.
     * Requests are restricted to /api/v1 on the configured PAW origin.
     */
    public async requestPawApi(
        pawHost: string,
        authHeader: string,
        method: PawRestMethod,
        requestPath: string,
        body?: any,
        timeoutMs?: number,
        options: PawRestRequestOptions = {}
    ): Promise<PawRestResponse> {
        const url = resolvePawApiUrl(pawHost, requestPath);
        const reqTimeout = timeoutMs && timeoutMs > 0 ? timeoutMs : 30000;
        const requestHeaders: Record<string, string> = {
            'Accept': options.accept || 'application/json',
            'Authorization': authHeader,
            'X-Requested-With': 'XMLHttpRequest'
        };
        if (method !== 'GET' && body !== undefined) {
            requestHeaders['Content-Type'] = options.contentType || 'application/json';
        }
        try {
            const response = await pawRequest(options.security || {}, {
                url,
                method,
                data: method === 'GET' ? undefined : body,
                timeout: reqTimeout,
                responseType: options.responseType,
                maxContentLength: options.responseType === 'arraybuffer'
                    ? 512 * 1024 * 1024
                    : 25 * 1024 * 1024,
                maxBodyLength: 25 * 1024 * 1024,
                headers: requestHeaders,
                validateStatus: () => true
            });
            const visibleHeaders = new Set(['content-type', 'content-length', 'etag', 'location', 'cache-control', 'x-request-id', 'x-correlation-id']);
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(response.headers || {})) {
                if (visibleHeaders.has(name.toLowerCase()) && value !== undefined) {
                    headers[name] = Array.isArray(value) ? value.join(', ') : String(value);
                }
            }
            return {
                status: response.status,
                statusText: response.statusText,
                headers,
                data: response.data
            };
        } catch (error: any) {
            throw formatPawRequestError('PAW REST request failed', error);
        }
    }

    /**
     * Lists the TM1 servers/databases available through a PAW instance using the
     * OAuth-routed endpoint `GET <pawHost>/api/v1/tm1/Servers`.
     */
    public async getPawServers(
        pawHost: string,
        authHeader: string,
        security?: PawConnectionSecurity
    ): Promise<{ Name: string; AcceptingClients: boolean }[]> {
        const host = this.normalizePawHost(pawHost);
        try {
            const request = {
                url: `${host}/api/v1/tm1/Servers`,
                method: 'GET' as const,
                headers: { 'Accept': 'application/json', 'Authorization': authHeader, 'X-Requested-With': 'XMLHttpRequest' },
                timeout: 30000
            };
            const response = security
                ? await pawRequest(security, request)
                : await axios.request({ ...request, httpsAgent: this.httpsAgent });
            const data = response.data;
            const rows = Array.isArray(data) ? data : (data.value || data.databases || data.servers || data.Servers || []);
            return rows.map((x: any) => ({
                Name: x.Name || x.name || x.ID || x.id || x.ServerName || x.serverName || (typeof x === 'string' ? x : ''),
                AcceptingClients: x.AcceptingClients !== false
            })).filter((x: any) => x.Name);
        } catch (error: any) {
            throw formatPawRequestError('Failed to list PAW servers', error);
        }
    }

    public async getAdminHostServers(
        adminHostUrl: string,
        security: PawConnectionSecurity = {}
    ): Promise<{ Name: string; AcceptingClients: boolean }[]> {
        const base = (adminHostUrl || '').trim().replace(/\/+$/, '').replace(/\/api\/v1\/?$/i, '');
        if (!/^https?:\/\//i.test(base)) {
            throw new Error('PAW Admin Host fallback must be a valid HTTP or HTTPS URL.');
        }
        try {
            const response = await pawRequest(security, {
                url: `${base}/api/v1/Servers`,
                method: 'GET',
                headers: { 'Accept': 'application/json' },
                timeout: 30000
            });
            const data = response.data || {};
            const rows = Array.isArray(data) ? data : (data.value || data.Servers || data.servers || []);
            return rows.map((row: any) => ({
                Name: row.Name || row.name || row.ServerName || row.serverName || '',
                AcceptingClients: row.AcceptingClients !== false
            })).filter((row: any) => row.Name);
        } catch (error: any) {
            throw formatPawRequestError('Failed to list Admin Host servers', error);
        }
    }

    public async probePawCapabilities(
        pawHost: string,
        authHeader: string,
        security: PawConnectionSecurity = {}
    ): Promise<PawCapabilityMatrix> {
        const probes: Record<Exclude<PawCapabilityId, 'health'>, string> = {
            discovery: '/api/v1/tm1/Servers',
            content: '/api/v1/content/assettypes',
            databases: '/api/v1/databases',
            useradmin: '/api/v1/useradmin/roles'
        };
        const results = await Promise.all(Object.entries(probes).map(async ([id, requestPath]) => {
            try {
                const response = await this.requestPawApi(
                    pawHost, authHeader, 'GET', requestPath, undefined, 15000, { security }
                );
                const supported = response.status >= 200 && response.status < 300;
                return [id, {
                    supported,
                    status: response.status,
                    message: supported ? undefined : response.status === 403
                        ? 'Available, but the signed-in user lacks permission.'
                        : `HTTP ${response.status}`
                }] as const;
            } catch (error: any) {
                return [id, { supported: false, message: error.message }] as const;
            }
        }));
        const capabilities = Object.fromEntries(results) as Omit<PawCapabilityMatrix, 'health'>;
        const available = Object.values(capabilities).find(capability => capability.supported)
            || Object.values(capabilities).find(capability => capability.status === 403);
        return {
            health: available
                ? { supported: true, status: available.status }
                : { supported: false, message: 'No documented PAW API family was reachable.' },
            ...capabilities
        };
    }

    /**
     * Connects to a PAW-routed TM1 server using an OAuth bearer header. Validates
     * the token against ActiveUser and stores the connection.
     */
    public async setConnectionWithOAuth(
        instanceName: string,
        restBaseUrl: string,
        authHeader: string,
        timeoutMs?: number,
        oauthEnv?: string,
        security?: PawConnectionSecurity
    ): Promise<void> {
        const reqTimeout = timeoutMs && timeoutMs > 0 ? timeoutMs : 20000;
        let url = restBaseUrl.replace(/\/+$/, '');
        if (url.toLowerCase().endsWith('/api/v1')) {
            url = url.substring(0, url.length - 7);
        }
        const extraHeaders = { 'X-Requested-With': 'XMLHttpRequest' };
        try {
            const request = {
                url: `${url}/api/v1/ActiveUser`,
                method: 'GET' as const,
                headers: { 'Accept': 'application/json', 'Authorization': authHeader, ...extraHeaders },
                timeout: reqTimeout
            };
            const response = security
                ? await pawRequest(security, request)
                : await axios.request({ ...request, httpsAgent: this.httpsAgent });
            if (security) {
                ProxyHelper.registerTlsPolicy(url, getPawTlsOptions(security));
            }
            const cookie = this.extractCookie(response);
            this.connections.set(instanceName, { url, authHeader, cookie, connected: true, extraHeaders, timeout: reqTimeout, oauthEnv });

            // Detect admin status (optional)
            try {
                const groupsResp = await axios.get(`${url}/api/v1/ActiveUser/Groups?$select=Name`, {
                    httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 10000
                });
                const groups = groupsResp.data?.value || [];
                this.connections.get(instanceName)!.isAdmin = groups.some((g: any) => g.Name === 'ADMIN');
            } catch { /* admin detection is optional */ }
        } catch (error: any) {
            this.connections.delete(instanceName);
            throw formatPawRequestError('OAuth connection failed', error);
        }
    }

    /** True if any connection uses the OAuth session of this environment. */
    public hasOAuthConnections(environmentName: string): boolean {
        return Array.from(this.connections.values()).some(c => c.oauthEnv === environmentName);
    }

    /** Swaps in a refreshed bearer header on every connection of an OAuth environment. */
    public updateOAuthAuthHeader(environmentName: string, authHeader: string): void {
        for (const c of this.connections.values()) {
            if (c.oauthEnv === environmentName) c.authHeader = authHeader;
        }
    }

    /**
     * Fallback for when the renewal timer could not run (e.g. after sleep): a 401
     * on an OAuth connection forces one token refresh through `renew` (which
     * returns the new bearer header) and retries the request once. Requests of
     * other connections are left alone.
     */
    public setOAuthRenewer(renew: (environmentName: string) => Promise<string>): void {
        this.oauthRenewer = renew;
        if (this.oauthRetryInstalled) return;
        this.oauthRetryInstalled = true;
        axios.interceptors.response.use(undefined, async (error) => {
            const config = error.config;
            if (error.response?.status !== 401 || !config || config._oauthRetried || !this.oauthRenewer) throw error;
            const requestUrl = (config.baseURL || '') + (config.url || '');
            const cfg = Array.from(this.connections.values())
                .find(c => c.oauthEnv && !c.impersonate && (requestUrl === c.url || requestUrl.startsWith(c.url + '/')));
            if (!cfg?.oauthEnv) throw error;

            config._oauthRetried = true;
            const sentHeader = config.headers?.Authorization || config.headers?.authorization;
            // Another request may already have renewed the token: then just retry with it
            const authHeader = sentHeader && sentHeader !== cfg.authHeader
                ? cfg.authHeader!
                : await this.oauthRenewer(cfg.oauthEnv).catch(() => { throw error; });
            config.headers.Authorization = authHeader;
            // The TM1 session behind the old cookie may be gone as well; the bearer opens a new one
            delete config.headers.Cookie;
            const response = await axios.request(config);
            // Keep what the retry worked with, so later requests don't send the stale cookie again
            cfg.cookie = this.extractCookie(response) || undefined;
            return response;
        });
    }

    // --- MDX EXECUTION ---

    public async executeMDXSet(instanceName: string, mdx: string, dimension?: string): Promise<string[]> {
        const cfg = this.getConfig(instanceName);
        try {
            // TM1py approach: wrap set expression in SELECT, execute as cellset, extract members
            const cubeName = dimension ? `}ElementAttributes_${dimension}` : '}Clients';
            const fullMdx = `SELECT {${mdx}} ON 0 FROM [${cubeName}]`;
            // Step 1: Create cellset
            const createResponse = await axios.post(
                `${cfg.url}/api/v1/ExecuteMDX`,
                { MDX: fullMdx },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000 }
            );
            this.updateCookieFromResponse(instanceName, createResponse);
            const cellsetId = createResponse.data.ID;
            // Step 2: Extract members from cellset
            const cellsetResponse = await axios.get(
                `${cfg.url}/api/v1/Cellsets('${cellsetId}')?$expand=Axes($expand=Tuples($expand=Members($select=Name)))`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 60000 }
            );
            this.updateCookieFromResponse(instanceName, cellsetResponse);
            // Delete cellset
            axios.delete(`${cfg.url}/api/v1/Cellsets('${cellsetId}')`, {
                httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 10000
            }).catch(() => {});
            const axes = cellsetResponse.data.Axes || [];
            if (axes.length > 0 && axes[0].Tuples) {
                return axes[0].Tuples.map((t: any) => t.Members?.[0]?.Name).filter(Boolean);
            }
            return [];
        } catch (error: any) {
            const detail = error.response?.data?.error?.message || error.message;
            throw new Error(`MDX execution failed: ${detail}. Check the set syntax — a TM1 set must use MDX form, e.g. {TM1SubsetAll([Dimension])} rather than a TI-style call.`);
        }
    }

    public async executeMDXView(instanceName: string, mdx: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.post(`${cfg.url}/api/v1/ExecuteMDX?$expand=Axes($expand=Tuples($expand=Members($select=Name))),Cells($select=Value,FormattedValue)`,
                { MDX: mdx },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 120000 }
            );
            this.updateCookieFromResponse(instanceName, response);
            return response.data;
        } catch (error: any) {
            throw new Error(`MDX execution failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- DATASOURCE PREVIEW ---

    public async previewCubeView(instanceName: string, cubeName: string, viewName: string, top: number = 10): Promise<{ headers: string[]; rows: string[][] }> {
        const cfg = this.getConfig(instanceName);
        try {
            // Execute the view to get row/column/title data
            const response = await axios.post(
                `${cfg.url}/api/v1/Cubes('${encodeURIComponent(cubeName)}')/Views('${encodeURIComponent(viewName)}')/tm1.Execute?$expand=Axes($expand=Hierarchies($select=Name),Tuples($expand=Members($select=Name))),Cells($select=Value,FormattedValue)`,
                {},
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, response);
            const data = response.data;
            const axes = data.Axes || [];
            const cells = data.Cells || [];

            // Axis 0 = columns, Axis 1 = rows, Axis 2 = slicer/titles (context dimensions)
            const titleDimNames: string[] = [];
            const titleElements: string[] = [];
            if (axes.length > 2) {
                const titleAxis = axes[2];
                for (const h of (titleAxis.Hierarchies || [])) {
                    titleDimNames.push(h.Name);
                }
                // Slicer axis has exactly one tuple with one member per title dimension
                const titleTuple = (titleAxis.Tuples || [])[0];
                if (titleTuple) {
                    for (const m of (titleTuple.Members || [])) {
                        titleElements.push(m.Name);
                    }
                }
            }

            // Build flat/relational view: all dimensions + Value
            const headers: string[] = [];
            const rows: string[][] = [];

            if (axes.length >= 2) {
                const colAxis = axes[0];
                const rowAxis = axes[1];
                const rowHierarchies = (rowAxis.Hierarchies || []).map((h: any) => h.Name);
                const colHierarchies = (colAxis.Hierarchies || []).map((h: any) => h.Name);
                const colTuples = colAxis.Tuples || [];
                const rowTuples = rowAxis.Tuples || [];
                const colCount = colTuples.length || 1;

                // Headers: row dims + col dims + title dims + Value
                headers.push(...rowHierarchies, ...colHierarchies, ...titleDimNames, 'Value');

                // Flatten: iterate row tuples × col tuples (cartesian product)
                let count = 0;
                for (let r = 0; r < rowTuples.length && count < top; r++) {
                    const rowMembers = (rowTuples[r].Members || []).map((m: any) => m.Name);
                    for (let c = 0; c < colCount && count < top; c++) {
                        const colMembers = (colTuples[c]?.Members || []).map((m: any) => m.Name);
                        const cellIdx = r * colCount + c;
                        const cellVal = cells[cellIdx]?.FormattedValue ?? cells[cellIdx]?.Value ?? '';
                        rows.push([...rowMembers, ...colMembers, ...titleElements, String(cellVal)]);
                        count++;
                    }
                }
            } else if (axes.length === 1) {
                const tuples = axes[0].Tuples || [];
                const hierarchies = (axes[0].Hierarchies || []).map((h: any) => h.Name);
                headers.push(...hierarchies, ...titleDimNames, 'Value');
                for (let i = 0; i < Math.min(tuples.length, top); i++) {
                    const members = (tuples[i].Members || []).map((m: any) => m.Name);
                    const cellVal = cells[i]?.FormattedValue ?? cells[i]?.Value ?? '';
                    rows.push([...members, ...titleElements, String(cellVal)]);
                }
            }
            return { headers, rows };
        } catch (error: any) {
            throw new Error(`View preview failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async previewDimensionSubset(instanceName: string, dimensionName: string, hierarchyName: string, subsetName: string, top: number = 10): Promise<{ headers: string[]; rows: string[][] }> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Dimensions('${encodeURIComponent(dimensionName)}')/Hierarchies('${encodeURIComponent(hierarchyName)}')/Subsets('${encodeURIComponent(subsetName)}')/Elements?$select=Name&$top=${top}`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, response);
            const elements = response.data.value || [];
            return {
                headers: [dimensionName],
                rows: elements.map((e: any) => [e.Name])
            };
        } catch (error: any) {
            throw new Error(`Subset preview failed: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    // --- CHORE MANAGEMENT ---

    public async getChores(instanceName: string): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        const url = `${cfg.url}/api/v1/Chores?$expand=Tasks($expand=Process($select=Name))`;
        console.log('[TM1Service] getChores URL:', url);
        try {
            const response = await axios.get(url, {
                httpsAgent: this.httpsAgent,
                headers: this.getHeaders(instanceName),
                timeout: 30000
            });
            this.updateCookieFromResponse(instanceName, response);
            const chores = response.data.value || [];
            console.log('[TM1Service] getChores success, count:', chores.length);
            return chores;
        } catch (error: any) {
            console.error('[TM1Service] getChores failed:', error.response?.status, error.response?.data?.error?.message || error.message);
            throw new Error(`Failed to get chores: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getChore(instanceName: string, choreName: string): Promise<any> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.get(
                `${cfg.url}/api/v1/Chores('${encodeURIComponent(choreName)}')?$expand=Tasks($expand=Process($select=Name))`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
            return response.data;
        } catch (error: any) {
            throw new Error(`Failed to get chore '${choreName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async updateChoreActive(instanceName: string, choreName: string, active: boolean): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.patch(
                `${cfg.url}/api/v1/Chores('${encodeURIComponent(choreName)}')`,
                { Active: active },
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to ${active ? 'activate' : 'deactivate'} chore '${choreName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async executeChore(instanceName: string, choreName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.post(
                `${cfg.url}/api/v1/Chores('${encodeURIComponent(choreName)}')/tm1.Execute`,
                {},
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 120000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to execute chore '${choreName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async createChore(instanceName: string, choreBody: any): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.post(
                `${cfg.url}/api/v1/Chores`,
                choreBody,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to create chore: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async updateChore(instanceName: string, choreName: string, choreBody: any): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.patch(
                `${cfg.url}/api/v1/Chores('${encodeURIComponent(choreName)}')`,
                choreBody,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to update chore '${choreName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async deleteChore(instanceName: string, choreName: string): Promise<void> {
        const cfg = this.getConfig(instanceName);
        try {
            const response = await axios.delete(
                `${cfg.url}/api/v1/Chores('${encodeURIComponent(choreName)}')`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 15000 }
            );
            this.updateCookieFromResponse(instanceName, response);
        } catch (error: any) {
            throw new Error(`Failed to delete chore '${choreName}': ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getChoreHistory(instanceName: string, choreName: string, top: number = 50): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        try {
            if (await this.isV12(instanceName)) {
                const needle = choreName.toLowerCase();
                const rows = await this.getV12ProcessLogEntries(instanceName, { top: 20000 });
                return rows.filter(e => String(e.Message).toLowerCase().includes(needle)).reverse().slice(0, top);
            }
            const safeName = choreName.replace(/'/g, "''");
            const filterStr = encodeURIComponent(`contains(Message,'${safeName}')`);
            const response = await axios.get(
                `${cfg.url}/api/v1/MessageLogEntries?$filter=${filterStr}&$orderby=TimeStamp desc&$top=${top}`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, response);
            return response.data.value || [];
        } catch (error: any) {
            throw new Error(`Failed to get chore history: ${error.response?.data?.error?.message || error.message}`);
        }
    }

    public async getChoreMessageLog(instanceName: string, sinceTimestamp: string): Promise<any[]> {
        const cfg = this.getConfig(instanceName);
        try {
            if (await this.isV12(instanceName)) {
                const rows = await this.getV12ProcessLogEntries(instanceName, { since: sinceTimestamp, top: 20000 });
                return rows.filter(e => String(e.Message).toLowerCase().includes('chore')).reverse().slice(0, 2000);
            }
            const filterStr = encodeURIComponent(`contains(tolower(Message),'chore') and TimeStamp ge ${sinceTimestamp}`);
            const response = await axios.get(
                `${cfg.url}/api/v1/MessageLogEntries?$filter=${filterStr}&$orderby=TimeStamp desc&$top=2000`,
                { httpsAgent: this.httpsAgent, headers: this.getHeaders(instanceName), timeout: 30000 }
            );
            this.updateCookieFromResponse(instanceName, response);
            return response.data.value || [];
        } catch (error: any) {
            console.error(`Failed to get chore message log:`, error.message);
            return [];  // Return empty on failure to not block the UI
        }
    }
}
