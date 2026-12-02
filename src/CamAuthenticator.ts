import * as puppeteer from 'puppeteer-core';
import * as vscode from 'vscode';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';

type BrowserPreference = 'edge' | 'chrome';

export interface BrowserResolutionOptions {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    exists?: (candidate: string) => boolean;
}

function findExisting(candidates: string[], exists: (candidate: string) => boolean): string {
    return candidates.find(candidate => candidate && exists(candidate)) || '';
}

function pathCandidates(commands: string[], platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
    const pathValue = env.PATH || env.Path || env.path || '';
    const separator = platform === 'win32' ? ';' : ':';
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    return pathValue
        .split(separator)
        .map(entry => entry.trim())
        .filter(Boolean)
        .flatMap(entry => commands.map(command => pathApi.join(entry, command)));
}

function browserCandidates(browser: BrowserPreference, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
    if (platform === 'win32') {
        const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((root): root is string => !!root);
        const relativePaths = browser === 'edge'
            ? ['Microsoft\\Edge\\Application\\msedge.exe']
            : [
                'Google\\Chrome\\Application\\chrome.exe',
                'Chromium\\Application\\chrome.exe',
                'BraveSoftware\\Brave-Browser\\Application\\brave.exe'
            ];
        const commands = browser === 'edge' ? ['msedge.exe'] : ['chrome.exe', 'chromium.exe', 'brave.exe'];
        return [
            ...roots.flatMap(root => relativePaths.map(relativePath => path.win32.join(root, relativePath))),
            ...pathCandidates(commands, platform, env)
        ];
    }

    if (platform === 'darwin') {
        const applications = browser === 'edge'
            ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
            : [
                '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                '/Applications/Chromium.app/Contents/MacOS/Chromium',
                '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
            ];
        const commands = browser === 'edge'
            ? ['microsoft-edge']
            : ['google-chrome', 'google-chrome-stable', 'chromium', 'brave-browser'];
        return [...applications, ...pathCandidates(commands, platform, env)];
    }

    const commands = browser === 'edge'
        ? ['microsoft-edge', 'microsoft-edge-stable', 'microsoft-edge-beta', 'microsoft-edge-dev']
        : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'brave-browser-stable'];
    return [
        ...commands.map(command => `/usr/bin/${command}`),
        ...commands.map(command => `/usr/local/bin/${command}`),
        ...pathCandidates(commands, platform, env)
    ];
}

export function resolveBrowserExecutable(
    preferred?: BrowserPreference,
    configuredPath?: string,
    options: BrowserResolutionOptions = {}
): string {
    const platform = options.platform || os.platform();
    const env = options.env || process.env;
    const exists = options.exists || fs.existsSync;
    const explicitPath = configuredPath?.trim().replace(/^"(.*)"$/, '$1') || '';

    if (explicitPath) {
        if (!exists(explicitPath)) {
            throw new Error(`Configured browser executable does not exist: ${explicitPath}. Check 'pa-code.auth.browserExecutablePath'.`);
        }
        return explicitPath;
    }

    const order: BrowserPreference[] = preferred === 'chrome'
        ? ['chrome', 'edge']
        : preferred === 'edge'
            ? ['edge', 'chrome']
            : ['edge', 'chrome'];

    for (const browser of order) {
        const executable = findExisting(browserCandidates(browser, platform, env), exists);
        if (executable) {
            return executable;
        }
    }
    return '';
}

export function buildBrowserLaunchArgs(appUrl: string, usePrivate: boolean, ignoreCertificateErrors: boolean, isEdge: boolean): string[] {
    const privateArg = isEdge ? '--inprivate' : '--incognito';
    return [
        '--window-size=900,700',
        '--no-first-run',
        '--no-default-browser-check',
        ...(ignoreCertificateErrors ? ['--ignore-certificate-errors'] : []),
        ...(usePrivate ? [privateArg] : []),
        '--app=' + appUrl
    ];
}

export class CamAuthenticator {

    private static isEdge(exePath: string): boolean {
        return exePath.toLowerCase().includes('edge') || exePath.toLowerCase().includes('msedge');
    }

    public static async loginAndGetPassport(cognosLoginUrl: string, onLog?: (text: string) => void, preferredBrowser?: BrowserPreference, usePrivate?: boolean, configuredBrowserPath?: string, ignoreCertificateErrors: boolean = false): Promise<string | null> {
        let browser: puppeteer.Browser | null = null;

        try {
            const exePath = resolveBrowserExecutable(preferredBrowser, configuredBrowserPath);
            if (!exePath) {
                throw new Error("Could not find a Chromium-based browser. Install Chrome, Chromium, Brave, or Edge, or set 'pa-code.auth.browserExecutablePath'.");
            }
            const isEdge = this.isEdge(exePath);
            if (onLog) {
                onLog(`[Auth] Launching ${isEdge ? 'Edge' : 'Chrome'}${usePrivate ? ' (private window)' : ''}${ignoreCertificateErrors ? ' (certificate errors ignored)' : ''}: ${exePath}`);
            }

            if (isEdge) {
                // Edge requires spawn+connect approach because Edge's Startup Boost
                // intercepts puppeteer.launch() and exits the process (Code: 0).
                browser = await this.launchEdge(exePath, cognosLoginUrl, onLog, usePrivate, ignoreCertificateErrors);
            } else {
                browser = await puppeteer.launch({
                    executablePath: exePath,
                    headless: false,
                    defaultViewport: null,
                    args: buildBrowserLaunchArgs(cognosLoginUrl, !!usePrivate, ignoreCertificateErrors, false)
                });
            }

            if (!browser) {
                throw new Error('Browser could not be started.');
            }

            const pages = await browser.pages();
            let page = pages.find(p => p.url() !== 'about:blank') || pages[0];

            // If page is still on about:blank, navigate explicitly
            if (page.url() === 'about:blank') {
                if (onLog) onLog('[Auth] Navigating to login page...');
                await page.goto(cognosLoginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
            }

            return await new Promise<string | null>((resolve) => {
                let resolved = false;
                let checkInterval: NodeJS.Timeout;

                browser?.on('disconnected', () => {
                    if (!resolved) {
                        clearInterval(checkInterval);
                        if (onLog) onLog('[Auth] Browser window closed by user.');
                        resolve(null);
                    }
                });

                // Poll for cam_passport cookie using CDP (catches cookies on ALL domains)
                checkInterval = setInterval(async () => {
                    if (resolved || !browser?.isConnected()) {
                        clearInterval(checkInterval);
                        return;
                    }

                    try {
                        // Always get fresh page list — redirects/navigation can invalidate old references
                        const currentPages = await browser!.pages();
                        const activePage = currentPages.find(p => p.url() !== 'about:blank') || currentPages[0];
                        if (!activePage) return;

                        // Use CDP to get ALL cookies across all domains (not just current page)
                        const client = await activePage.createCDPSession();
                        const { cookies } = await client.send('Network.getAllCookies');
                        await client.detach();

                        // Case-insensitive match: cam_passport, CAMPassport, etc.
                        const passportCookie = cookies.find((c: any) => c.name.toLowerCase() === 'cam_passport');

                        if (passportCookie && passportCookie.value && passportCookie.value.length > 20) {
                            resolved = true;
                            clearInterval(checkInterval);

                            if (onLog) onLog(`[Auth] Success! Captured ${passportCookie.name} cookie.`);

                            // Give Cognos time to persist the session
                            setTimeout(() => {
                                resolve(passportCookie.value);
                            }, 1500);
                        }
                    } catch (err: any) {
                        // Log poll errors for diagnostics (page may have navigated)
                        if (onLog && err.message && !err.message.includes('Target closed')) {
                            onLog(`[Auth] Poll: ${err.message}`);
                        }
                    }
                }, 800);
            });

        } catch (error: any) {
            vscode.window.showErrorMessage(`Failed to start login window: ${error.message}`);
            return null;
        } finally {
            if (browser && browser.isConnected()) {
                await browser.close();
            }
        }
    }

    /**
     * Launch Edge via spawn + puppeteer.connect() to bypass Startup Boost interference.
     */
    private static async launchEdge(exePath: string, url: string, onLog?: (text: string) => void, usePrivate?: boolean, ignoreCertificateErrors: boolean = false): Promise<puppeteer.Browser> {
        const { spawn } = require('child_process');
        const userDataDir = path.join(os.tmpdir(), 'pa-code-edge-profile');
        const debugPort = 9222 + Math.floor(Math.random() * 777);

        // Clean stale lock files from previous sessions
        for (const lockFile of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile']) {
            try { fs.unlinkSync(path.join(userDataDir, lockFile)); } catch { }
        }

        const args = [
            `--remote-debugging-port=${debugPort}`,
            `--user-data-dir=${userDataDir}`,
            '--window-size=900,700',
            '--no-first-run',
            '--no-default-browser-check',
            ...(ignoreCertificateErrors ? ['--ignore-certificate-errors'] : []),
            '--disable-features=msEdgeRedirect,msEdgeDiscoverBar,msEdgeSidebarV2,msEdgeShoppingAssist,msEdgeStartupBoost',
            ...(usePrivate ? ['--inprivate'] : []),
            url
        ];

        const browserProc = spawn(exePath, args, {
            detached: true,
            stdio: ['ignore', 'ignore', 'pipe']
        });
        browserProc.unref();

        // Read WebSocket URL from stderr (Edge prints "DevTools listening on ws://...")
        const wsUrl = await new Promise<string>((resolve) => {
            let data = '';
            const timeout = setTimeout(() => resolve(''), 15000);
            browserProc.stderr.on('data', (chunk: Buffer) => {
                data += chunk.toString();
                const match = data.match(/DevTools listening on (ws:\/\/[^\s]+)/);
                if (match) {
                    clearTimeout(timeout);
                    resolve(match[1]);
                }
            });
            browserProc.stderr.on('close', () => { clearTimeout(timeout); resolve(''); });
        });

        if (wsUrl) {
            if (onLog) onLog('[Auth] Connected to Edge via WebSocket.');
            return await puppeteer.connect({ browserWSEndpoint: wsUrl });
        }

        // Fallback: poll the HTTP debug endpoint
        if (onLog) onLog(`[Auth] Polling debug port ${debugPort}...`);
        const http = require('http');
        for (let i = 0; i < 20; i++) {
            await new Promise(r => setTimeout(r, 500));
            try {
                const json = await new Promise<string>((resolve, reject) => {
                    const req = http.get(`http://127.0.0.1:${debugPort}/json/version`, (res: any) => {
                        let body = '';
                        res.on('data', (d: string) => body += d);
                        res.on('end', () => resolve(body));
                    });
                    req.on('error', reject);
                    req.setTimeout(2000, () => { req.destroy(); reject(new Error('timeout')); });
                });
                const { webSocketDebuggerUrl } = JSON.parse(json);
                if (onLog) onLog('[Auth] Connected to Edge via HTTP fallback.');
                return await puppeteer.connect({ browserWSEndpoint: webSocketDebuggerUrl });
            } catch { }
        }

        throw new Error('Edge started but could not connect to debugging port. Try closing all Edge windows first.');
    }
}