import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { MDXGenerator, ViewConfig, SubsetConfig } from '../MDXGenerator';
import { resolveBrowserExecutable, buildBrowserLaunchArgs } from '../CamAuthenticator';
import { objectExistsWithVisibility } from '../SaveObjectHelpers';
import { ProcessParser } from '../processParser';
import { ProcessCodeLensProvider } from '../ProcessCodeLensProvider';
import { parsePawRequestBody } from '../PawRestPanel';
import { PAW_FEATURE_GROUPS, PAW_FEATURE_OPERATIONS, getPawFeatureOperation, resolvePawFeaturePath } from '../PawRestFeatureCatalog';
import { getPawTlsOptions, pawRequestConfig } from '../PawHttpClient';
import { createPawPkceChallenge } from '../PawOAuthService';
import { resolvePawApiUrl } from '../TM1Service';
import { CelebrationPanel } from '../CelebrationPanel';
import { WhatsNewPanel } from '../WhatsNewPanel';

suite('Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');

	test('Sample test', () => {
		assert.strictEqual(-1, [1, 2, 3].indexOf(5));
		assert.strictEqual(-1, [1, 2, 3].indexOf(0));
	});
});

suite('CAM browser executable resolution', () => {
	const existing = (...paths: string[]) => (candidate: string) => paths.includes(candidate);

	test('configured executable takes precedence', () => {
		const configured = '/opt/company/browser';
		const result = resolveBrowserExecutable('edge', configured, {
			platform: 'linux',
			env: { PATH: '/usr/bin' },
			exists: existing(configured, '/usr/bin/microsoft-edge')
		});
		assert.strictEqual(result, configured);
	});

	test('invalid configured executable reports the setting', () => {
		assert.throws(
			() => resolveBrowserExecutable('chrome', '/missing/browser', {
				platform: 'linux',
				env: {},
				exists: () => false
			}),
			/pa-code\.auth\.browserExecutablePath/
		);
	});

	test('detects Fedora Chrome Stable path', () => {
		const result = resolveBrowserExecutable('chrome', '', {
			platform: 'linux',
			env: {},
			exists: existing('/usr/bin/google-chrome-stable')
		});
		assert.strictEqual(result, '/usr/bin/google-chrome-stable');
	});

	test('detects Chromium and Brave through PATH', () => {
		const chromium = resolveBrowserExecutable('chrome', '', {
			platform: 'linux',
			env: { PATH: '/opt/bin:/custom/bin' },
			exists: existing('/custom/bin/chromium')
		});
		assert.strictEqual(chromium, '/custom/bin/chromium');

		const brave = resolveBrowserExecutable('chrome', '', {
			platform: 'linux',
			env: { PATH: '/opt/bin' },
			exists: existing('/opt/bin/brave-browser')
		});
		assert.strictEqual(brave, '/opt/bin/brave-browser');
	});

	test('preferred browser falls back to another Chromium browser', () => {
		const result = resolveBrowserExecutable('edge', '', {
			platform: 'linux',
			env: {},
			exists: existing('/usr/bin/chromium')
		});
		assert.strictEqual(result, '/usr/bin/chromium');
	});
});

suite('CAM certificate handling', () => {
	test('secure default does not ignore certificate errors', () => {
		const args = buildBrowserLaunchArgs('https://cam.example.com', false, false, false);
		assert.strictEqual(args.includes('--ignore-certificate-errors'), false);
	});

	test('explicit opt-in re-enables certificate error bypass', () => {
		const args = buildBrowserLaunchArgs('https://cam.example.com', true, true, false);
		assert.strictEqual(args.includes('--ignore-certificate-errors'), true);
		assert.strictEqual(args.includes('--incognito'), true);
	});
});

suite('PAW REST request validation', () => {
	test('builds a same-origin PAW API URL', () => {
		assert.strictEqual(
			resolvePawApiUrl('https://paw.example.com/api/v1/', '/api/v1/content/users?$top=5'),
			'https://paw.example.com/api/v1/content/users?$top=5'
		);
	});

	suite('Christmas Edition', () => {
		test('is enabled by default in the extension manifest', () => {
			const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));
			assert.strictEqual(manifest.contributes.configuration.properties['pa-code.christmasEdition.enabled'].default, true);
		});

		test('cycles festive process progress messages with elapsed time', () => {
			assert.strictEqual(CelebrationPanel.CHRISTMAS_PROGRESS_INTERVAL_MS, 3000);
			const first = CelebrationPanel.christmasProcessProgressMessage(0, '0:00');
			const second = CelebrationPanel.christmasProcessProgressMessage(1, '0:01');
			const wrapped = CelebrationPanel.christmasProcessProgressMessage(6, '0:06');
			assert.match(first, /🎄.*0:00/);
			assert.match(second, /🛷.*0:01/);
			assert.strictEqual(wrapped.replace('0:06', '0:00'), first);
		});

		test('renders the Christmas release as the newest animated Whats New slide', () => {
			const render = Reflect.get(WhatsNewPanel, 'html') as (version: string, christmasEnabled: boolean) => string;
			const html = render('3.11.0', true);
			assert.match(html, /CHRISTMAS EDITION · NEXT RELEASE/);
			assert.match(html, /PAW REST connection &amp; Feature Center/);
			assert.match(html, /pa-code\.christmasEdition\.enabled/);
			assert.match(html, /class="snow"/);
			const script = html.match(/<script>([\s\S]*?)<\/script>/);
			assert.ok(script);
			assert.doesNotThrow(() => new Function(script[1]));
		});
	});

	test('rejects absolute and non-API paths', () => {
		assert.throws(() => resolvePawApiUrl('https://paw.example.com', 'https://evil.example/api/v1/users'), /relative PAW API path/);
		assert.throws(() => resolvePawApiUrl('https://paw.example.com', '/oauth2/token'), /must start with \/api\/v1/);
	});

	test('parses JSON bodies and ignores GET bodies', () => {
		assert.deepStrictEqual(parsePawRequestBody('POST', '{"name":"Forecast"}'), { name: 'Forecast' });
		assert.strictEqual(parsePawRequestBody('GET', '{"ignored":true}'), undefined);
		assert.throws(() => parsePawRequestBody('PUT', '{bad json}'), /valid JSON/);
	});

	test('resolves feature paths and encodes user input', () => {
		const operation = getPawFeatureOperation('assetChildren');
		assert.ok(operation);
		assert.strictEqual(
			resolvePawFeaturePath(operation, { assetId: "folder/John's plan" }),
			"/api/v1/content/assets('folder%2FJohn%27s%20plan')/assets"
		);
	});

	test('requires parameters used by feature paths', () => {
		const operation = getPawFeatureOperation('databaseStart');
		assert.ok(operation);
		assert.throws(() => resolvePawFeaturePath(operation, {}), /Database name is required/);
	});

	test('keeps the PAW feature catalog internally consistent', () => {
		const groupIds = new Set(PAW_FEATURE_GROUPS.map(group => group.id));
		const operationIds = PAW_FEATURE_OPERATIONS.map(operation => operation.id);
		assert.strictEqual(new Set(operationIds).size, operationIds.length);
		for (const operation of PAW_FEATURE_OPERATIONS) {
			assert.ok(groupIds.has(operation.group), `Unknown group for ${operation.id}`);
			assert.ok(operation.path.startsWith('/api/v1/'), `Unsafe path for ${operation.id}`);
			const parameterNames = new Set((operation.parameters || []).map(parameter => parameter.name));
			for (const placeholder of operation.path.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
				assert.ok(parameterNames.has(placeholder[1]), `Missing parameter ${placeholder[1]} for ${operation.id}`);
			}
		}
		assert.ok(!operationIds.includes('ping'));
		assert.ok(!operationIds.includes('health'));
		assert.ok(!PAW_FEATURE_OPERATIONS.some(operation => /^\/api\/v1\/(?:Ping|health)$/i.test(operation.path)));
	});

	test('uses the RFC 7636 PKCE S256 challenge', () => {
		assert.strictEqual(
			createPawPkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
			'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
		);
	});

	test('verifies PAW certificates unless the connection explicitly opts out', () => {
		assert.strictEqual(getPawTlsOptions({}).rejectUnauthorized, true);
		assert.strictEqual(getPawTlsOptions({ pawIgnoreCertificateErrors: false }).rejectUnauthorized, true);
		assert.strictEqual(getPawTlsOptions({ pawIgnoreCertificateErrors: true }).rejectUnauthorized, false);
		assert.strictEqual((pawRequestConfig({}, { url: 'https://paw.example.com' }) as any).paCodeTls.rejectUnauthorized, true);
	});
});

suite('Save object collision detection', () => {
	const objects = [
		{ Name: 'Shared Name', isPrivate: false },
		{ Name: 'Private Name', isPrivate: true }
	];

	test('matches names case-insensitively within the selected visibility', () => {
		assert.strictEqual(objectExistsWithVisibility(objects, ' shared name ', false), true);
		assert.strictEqual(objectExistsWithVisibility(objects, 'PRIVATE NAME', true), true);
	});

	test('does not treat the other visibility as an overwrite', () => {
		assert.strictEqual(objectExistsWithVisibility(objects, 'Shared Name', true), false);
		assert.strictEqual(objectExistsWithVisibility(objects, 'Private Name', false), false);
	});
});

suite('TM1 section CodeLens', () => {
	const content = [
		'#SECTION Prolog',
		'',
		"sVersion = '1';",
		'ExecuteProcess(\'Load\');',
		'',
		'#SECTION Metadata',
		'',
		'',
		'#SECTION Data',
		'CellPutN(1, \'Cube\', \'Element\');',
		'',
		'#SECTION Epilog',
		'',
		'#JSON_PROPERTIES',
		'{}'
	].join('\n');

	test('summaries exclude structural separator lines', () => {
		assert.deepStrictEqual(ProcessParser.getSectionSummaries(content), [
			{ name: 'Prolog', headerLine: 0, lineCount: 2 },
			{ name: 'Metadata', headerLine: 5, lineCount: 0 },
			{ name: 'Data', headerLine: 8, lineCount: 1 },
			{ name: 'Epilog', headerLine: 11, lineCount: 0 }
		]);
	});

	test('provider adds one navigation lens per section', async () => {
		const document = await vscode.workspace.openTextDocument({ language: 'tm1', content });
		const tokenSource = new vscode.CancellationTokenSource();
		try {
			const result = new ProcessCodeLensProvider().provideCodeLenses(document, tokenSource.token);
			const lenses = await Promise.resolve(result);
			assert.deepStrictEqual(
				lenses.map(lens => lens.command?.title),
				[
					'Prolog · 2 TM1 lines · Go to line',
					'Metadata · 0 TM1 lines · Go to line',
					'Data · 1 TM1 line · Go to line',
					'Epilog · 0 TM1 lines · Go to line'
				]
			);
			assert.deepStrictEqual(lenses.map(lens => lens.range.start.line), [0, 5, 8, 11]);
		} finally {
			tokenSource.dispose();
		}
	});
});

// ---------------------------------------------------------------------------
// MDXGenerator — axis contiguity fix (single populated axis must be COLUMNS,
// otherwise TM1 rejects with "Sequence gap in selection axes").
// ---------------------------------------------------------------------------
suite('MDXGenerator axis contiguity', () => {
	test('only rows → single axis lands ON COLUMNS (no ON ROWS)', () => {
		const cfg: ViewConfig = {
			cube: 'Sales',
			columns: [],
			rows: [{ dimension: 'Month', hierarchy: 'Month', subsetType: 'members', selectedMembers: ['Jan', 'Feb'] }],
			titles: [],
			suppressZeroesRows: false,
			suppressZeroesCols: false,
			calculatedMembers: []
		};
		const mdx = MDXGenerator.generateViewMDX(cfg);
		assert.ok(/ON COLUMNS/.test(mdx), 'single axis should be ON COLUMNS');
		assert.ok(!/ON ROWS/.test(mdx), 'must not emit ON ROWS when columns are empty');
		assert.ok(/FROM \[Sales\]/.test(mdx));
	});

	test('rows + columns → COLUMNS and ROWS, plus WHERE from titles', () => {
		const cfg: ViewConfig = {
			cube: 'Sales',
			columns: [{ dimension: 'Region', hierarchy: 'Region', subsetType: 'all' }],
			rows: [{ dimension: 'Month', hierarchy: 'Month', subsetType: 'all' }],
			titles: [{ dimension: 'Year', hierarchy: 'Year', selectedElement: '2025' }],
			suppressZeroesRows: false,
			suppressZeroesCols: false,
			calculatedMembers: []
		};
		const mdx = MDXGenerator.generateViewMDX(cfg);
		assert.ok(/ON COLUMNS/.test(mdx));
		assert.ok(/ON ROWS/.test(mdx));
		assert.ok(mdx.includes('WHERE ([Year].[Year].[2025])'), 'context member should be in WHERE');
	});

	test('empty view (no rows/columns) → empty string', () => {
		const cfg: ViewConfig = {
			cube: 'Sales', columns: [], rows: [], titles: [],
			suppressZeroesRows: false, suppressZeroesCols: false, calculatedMembers: []
		};
		assert.strictEqual(MDXGenerator.generateViewMDX(cfg), '');
	});
});

suite('MDXGenerator subset MDX', () => {
	test('explicit members', () => {
		const cfg: SubsetConfig = {
			dimension: 'Month', hierarchy: 'Month', baseSelection: 'members',
			selectedMembers: ['Jan', 'Feb'], structureType: 'none', filters: [],
			sorting: { type: 'none', direction: 'ASC' } as any
		};
		const mdx = MDXGenerator.generateSubsetMDX(cfg);
		assert.ok(mdx.includes('[Month].[Month].[Jan]'));
		assert.ok(mdx.includes('[Month].[Month].[Feb]'));
	});

	test('all members fallback', () => {
		const cfg: SubsetConfig = {
			dimension: 'Month', hierarchy: 'Month', baseSelection: 'all',
			structureType: 'none', filters: [], sorting: { type: 'none', direction: 'ASC' } as any
		};
		const mdx = MDXGenerator.generateSubsetMDX(cfg);
		assert.ok(/Members|TM1SUBSETALL/i.test(mdx), 'should produce an all-members set');
	});
});

// ---------------------------------------------------------------------------
// Pure UI predicates shared across panels (control-object filter, level clamp).
// These mirror the logic embedded in the webview scripts.
// ---------------------------------------------------------------------------
suite('Object list predicates', () => {
	const isControl = (n: string) => n.charAt(0) === '}';
	const visible = (list: string[], showControl: boolean) => showControl ? list : list.filter(n => !isControl(n));

	test('control filter hides }-prefixed names unless enabled', () => {
		const list = ['Sales', '}Clients', 'Budget', '}StatsByCube'];
		assert.deepStrictEqual(visible(list, false), ['Sales', 'Budget']);
		assert.deepStrictEqual(visible(list, true), list);
	});

	const clampLevel = (raw: string, max: number) => {
		let v = String(raw).replace(/[^0-9]/g, '');
		if (v.length > 2) { v = v.slice(0, 2); }
		if (v !== '' && parseInt(v) > max) { v = String(max); }
		return v;
	};

	test('level clamp: strips non-digits, caps length and max', () => {
		assert.strictEqual(clampLevel('05', 50), '05');
		assert.strictEqual(clampLevel('999', 50), '50');
		assert.strictEqual(clampLevel('7a', 50), '7');
		assert.strictEqual(clampLevel('80', 50), '50');
		assert.strictEqual(clampLevel('12', 8), '8');
	});
});

// ---------------------------------------------------------------------------
// Webview template escaping smoke test: the embedded <script> template
// literals must evaluate to syntactically valid JS. This guards the recurring
// backslash-escaping bug class in the panel scripts.
// ---------------------------------------------------------------------------
suite('Webview script templates', () => {
	const root = path.resolve(__dirname, '..', '..');
	const specs: [string, string, string][] = [
		['MDXWizardPanel.ts', 'export function mdxBuilderScript(): string {', 'return `'],
		['LogViewerPanel.ts', 'private _script(): string {', 'return /* js */ `'],
		['CubeViewerPanel.ts', 'function CUBE_VIEWER_SCRIPT', 'return /* js */ `'],
		['SubsetEditorPanel.ts', 'function SUBSET_EDITOR_SCRIPT(): string {', 'return /* js */ `'],
	];

	for (const [file, startMarker, retMarker] of specs) {
		test(`${file} embedded script is valid JS`, function () {
			const full = path.join(root, 'src', file);
			if (!fs.existsSync(full)) { this.skip(); return; }
			const s = fs.readFileSync(full, 'utf8');
			const i = s.indexOf(startMarker);
			assert.ok(i >= 0, `start marker not found in ${file}`);
			const rt = s.indexOf(retMarker, i) + retMarker.length;
			const end = s.indexOf('`;', rt);
			const body = s.slice(rt, end);
			// Neutralise ${...} interpolations (allow one nested {...}) then evaluate
			// the template literal so \\ -> \ etc. produce the real runtime JS.
			const neutral = body.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '0');
			const runtime = eval('`' + neutral + '`');
			assert.ok(runtime.length > 100, 'runtime script should be non-trivial');
			// eslint-disable-next-line no-new-func
			assert.doesNotThrow(() => new Function(runtime), `${file} script should parse`);
		});
	}
});
