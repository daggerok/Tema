/// <reference types="bun" />
/// <reference lib="esnext" />
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FetchFunction, CLOSED_FUNDS, REMOVED_FUNDS, onValidExchange, takeOffExchange, CONTROL_NAMES, HOLDINGS_GUARD_RELAX, RETURNS_BASIS, closedFund, SEC_COMPANY_TICKERS_MF_URL, SOFT_DEADLINE_MS,
  createPacedHttpClient, createProviderHttpClients, createRequestGate, decodeTemaCsv, deriveTemaMetrics,
  filterFundFromIndex, findTemaHoldingsCsvUrl, holdingsWeightCount, indexFundFromMeta, installSystemCa,
  isCertError, isRetryableHttpStatus, isoFromDateLabel, minimalIndexFund, normalizeTemaDate, nportIsFresh, nportTickers,
  printUpdaterConfig, parseCsv, parseNportFiling, parseSecCompanyNames, parseSecFundTickers,
  parseTemaCatalog, parseTemaFundPage, parseTemaHoldingsCsv, parseYahooChart, passesFundFilters, passesRange, passesStaticFundFilters,
  readTemaNport, readUpdaterConfig, resetSecState, resolveControls, responseText, retryDelayMilliseconds, runUpdater, runtimeControls,
  dividendYieldBasisFor, samePublishedContent, selectUpdateBatch, temaNportRows, temaSeriesName, updaterHelpText, withReturnsContract,
  writeJsonIfChanged, yahooChartUrl, holdingsGuard, yahooDistributionRows, yahooHistoryRows, buildTemaFundMeta, shiftIsoDate, allFundsFailed,
  retainCatalogEntries,
  cliFlags, CLI_FLAGS_HELP,
} from './update-data.ts';

// ---------------------------------------------------------------------------
// Shared setup: clean environment, pinned TZ, restored fetch / exit code / console
// ---------------------------------------------------------------------------
const configFile = JSON.parse(readFileSync(new URL('./update-data.config.json', pathToFileURL(__filename).href), 'utf8')) as Record<string, string>;
const realFetch = globalThis.fetch;
const realExitCode = process.exitCode;
const realLog = console.log;
const realError = console.error;
const savedEnv = { ...process.env };
const isControlVar = (key: string): boolean =>
  (CONTROL_NAMES as readonly string[]).includes(key) || key.startsWith('TEMA_') || ['ASSET_CLASS', 'HISTORICAL_PAGE_SIZE', 'NODE_USE_SYSTEM_CA', 'ETF_UPDATER_SYSTEM_CA', 'GITHUB_STEP_SUMMARY'].includes(key);

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (isControlVar(key)) delete process.env[key];
  process.env.TZ = 'UTC';
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.exitCode = realExitCode ?? 0;
  console.log = realLog;
  console.error = realError;
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

// Small inline samples of the official Tema VOLT holdings CSV and fund page (no network, no fixture files)
const holdingsFixture = `holdings_date,ticker,cusip,proper_name,shares,market_value,percent_of_nav,is_cash,country,sector
2026-09-29,BELFB,077347300,BEL FUSE INC,199922,48804958.64,0.0671,0,United States,Information Technology
2026-09-29,APH,032095101,AMPHENOL CORP,575893,48547779.9,0.0668,0,United States,Information Technology
2026-09-29,ETN,G29183103,EATON CORP PLC,107327,46119485.17,0.8661,0,Ireland,Industrials
`;
const fundPageFixture = `<h1>VOLT Tema Electrification ETF</h1>
<div class="box"><div class="col-specification"><span>Ticker</span></div><div class="col-details">VOLT</div></div>
<div class="box"><div class="col-specification"><span>CUSIP</span></div><div class="col-details">87975E834</div></div>
<div class="box"><div class="col-specification"><span>Inception Date</span></div><div class="col-details">12/03/24</div></div>
<div class="box"><div class="col-specification"><span>Total Expense Ratio</span></div><div class="col-details">0.75%</div></div>
<div class="box"><div class="col-specification"><span>AUM</span></div><div class="col-details">$734,149,760</div></div>
<div class="box"><div class="col-specification"><span>Primary Exchange</span></div><div class="col-details">Nasdaq</div></div>
<div class="box"><div class="col-specification"><span>Shares Outstanding</span></div><div class="col-details">20,500,000</div></div>
<div class="box"><div class="col-specification"><span># of Holdings</span></div><div class="col-details">27</div></div>
<div class="price-table__row"><span>NAV</span><span>$35.81</span></div>
<div class="price-table__row"><span>Market Price</span><span>$35.85</span></div>
<div class="price-table__row"><span>Premium/Discount</span><span>0.11%</span></div>
<div class="as-of-date-container"> As of September 29, 2026 </div>
`;
const epoch = (date: string): number => Date.parse(`${date}T00:00:00Z`) / 1000;

// ---------------------------------------------------------------------------
// Offline multi-fund harness: injected provider clients, per-test temp feed directory
// ---------------------------------------------------------------------------
const okResponse = (body: string, contentType = 'text/html') => new Response(body, { status: 200, headers: { 'content-type': contentType } });
const csvUrlFor = (ticker: string) => `https://temaetfs.com/hubfs/Website/Holdings/${ticker}-holdings-09292026.csv`;

function dailyChart(startIso: string, days: number, dividends: Record<string, { date: number; amount: number }> = {}) {
  const timestamp = Array.from({ length: days }, (_unused, index) => epoch(startIso) + index * 86_400);
  const close = timestamp.map((_value, index) => 20 + index * 0.01);
  return { chart: { result: [{
    meta: { longName: 'Test ETF', exchangeName: 'Nasdaq', currency: 'USD', regularMarketPrice: close.at(-1) },
    timestamp,
    indicators: { quote: [{ close }], adjclose: [{ adjclose: close }] },
    events: { dividends },
  }] } };
}

/** A chart whose adjusted closes follow Yahoo: each distribution multiplies every earlier day by 1 - amount / close of the day before its ex-date. */
function adjustedChart(startIso: string, days: number, dividends: Array<[number, number]>) {
  const payload = dailyChart(startIso, days);
  const result = payload.chart.result[0];
  const close = result.indicators.quote[0].close;
  result.indicators.adjclose[0].adjclose = close.map((value, index) => dividends.reduce((adjusted, [at, amount]) => (at > index ? adjusted * (1 - amount / close[at - 1]) : adjusted), value));
  result.events.dividends = Object.fromEntries(dividends.map(([at, amount]) => [String(result.timestamp[at]), { date: result.timestamp[at], amount }]));
  return payload;
}

/** The last `days` of a chart, as Yahoo answers a period1 window (the distributions inside it only). */
function windowOf(payload: ReturnType<typeof adjustedChart>, days: number) {
  const result = payload.chart.result[0];
  const from = result.timestamp[result.timestamp.length - days];
  return { chart: { result: [{
    ...result,
    timestamp: result.timestamp.slice(-days),
    indicators: { quote: [{ close: result.indicators.quote[0].close.slice(-days) }], adjclose: [{ adjclose: result.indicators.adjclose[0].adjclose.slice(-days) }] },
    events: { dividends: Object.fromEntries(Object.entries(result.events.dividends).filter(([, event]) => event.date >= from)) },
  }] } };
}

function temaPage(ticker: string, ter: string | null = '0.75%', inception = '12/03/24'): string {
  let html = fundPageFixture.replace(/VOLT/g, ticker).replace('12/03/24', inception);
  if (ter === null) html = html.replace(/<div class="box"><div class="col-specification"><span>Total Expense Ratio<\/span><\/div><div class="col-details">0\.75%<\/div><\/div>\n/, '');
  return `${html}<a href="${csvUrlFor(ticker)}">Download Holdings (CSV)</a>`;
}

function issuerFor(tickers: string[], options: { ter?: string | null; down?: boolean; csvGone?: boolean; inception?: string } = {}) {
  const catalog = tickers.map((ticker) => `<a href="https://temaetfs.com/${ticker.toLowerCase()}">${ticker} Tema ETF</a>`).join('');
  return { fetch: async (input: string | URL) => {
    const url = String(input);
    if (url === 'https://temaetfs.com/funds') return okResponse(catalog);
    if (options.down) return new Response('unavailable', { status: 503 });
    const ticker = tickers.find((item) => url === `https://temaetfs.com/${item.toLowerCase()}`);
    if (ticker) return okResponse(temaPage(ticker, options.ter, options.inception));
    if (url.startsWith('https://temaetfs.com/hubfs/')) return options.csvGone ? new Response('gone', { status: 404 }) : okResponse(holdingsFixture, 'text/csv');
    return new Response('not found', { status: 404 });
  } };
}

function nportClient(reportDate: string) {
  const xml = `<edgarSubmission><genInfo><regName>Tema ETF Trust</regName><regCik>0001944285</regCik><seriesName>Tema Electrification ETF</seriesName><seriesId>S000088946</seriesId><repPdDate>${reportDate}</repPdDate></genInfo><formData><fundInfo><netAssets>1000.5</netAssets></fundInfo><invstOrSec><name>OLD CO</name><cusip>111111111</cusip><valUSD>10</valUSD><pctVal>100</pctVal><balance>3</balance><assetCat>EC</assetCat></invstOrSec></formData></edgarSubmission>`;
  return { fetch: async (input: string | URL) => {
    const url = String(input);
    if (url.includes('company_tickers_mf')) return okResponse(JSON.stringify({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [[1944285, 'S000088946', 'C000259059', 'VOLT']] }), 'application/json');
    if (url.includes('submissions')) return okResponse(JSON.stringify({ cik: '1944285', filings: { recent: { form: ['NPORT-P'], accessionNumber: ['0001193125-26-000001'], filingDate: ['2026-07-30'], reportDate: [reportDate] } } }), 'application/json');
    if (url.includes('browse-edgar')) return okResponse('<feed><entry><content><filing-type>NPORT-P</filing-type><accession-number>0001193125-26-000001</accession-number><filing-date>2026-07-30</filing-date><filing-href>https://www.sec.gov/Archives/edgar/data/1944285/000119312526000001/0001193125-26-000001-index.htm</filing-href></content></entry></feed>', 'application/atom+xml');
    if (url.includes('primary_doc')) return okResponse(xml, 'text/xml');
    if (url.includes('company_tickers')) return okResponse(JSON.stringify({ 0: { ticker: 'OLDC', title: 'Old Co' } }), 'application/json');
    return new Response('not found', { status: 404 });
  } };
}

// the swing block's own chart request (period1=0, daily bars since listing) gets 300 daily closes from 2025-11-30
// and one distribution of 0.25 on its last day; the chart starts at the listing (dividends block, read from this same request)
const SWING_LAST = epoch('2025-11-30') + 299 * 86_400;
const SWING_CHART = dailyChart('2025-11-30', 300, { [String(SWING_LAST)]: { date: SWING_LAST, amount: 0.25 } });
Object.assign(SWING_CHART.chart.result[0].meta, { dataGranularity: '1d', firstTradeDate: epoch('2025-11-30') });
const yahooFor = (payload: unknown, urls: string[] = []) => ({ fetch: async (input: string | URL) => { urls.push(String(input)); return okResponse(JSON.stringify(String(input).includes('includePrePost=false') ? SWING_CHART : payload), 'application/json'); } });
const downClient = { fetch: async () => new Response('unavailable', { status: 503 }) };
const healthy = (tickers: string[], chart: unknown = dailyChart('2026-09-01', 29)) => ({ issuer: issuerFor(tickers), yahoo: yahooFor(chart), sec: downClient });

async function treeSnapshot(directory: string): Promise<string> {
  const files: Array<[string, string]> = [];
  async function visit(path: string): Promise<void> {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child);
      else files.push([child.slice(directory.length + 1), await readFile(child, 'utf8')]);
    }
  }
  await visit(directory);
  return JSON.stringify(files);
}

// Back-dating every file lets a test prove that a rerun does not touch a single one of them.
const OLD_MTIME = new Date('2001-09-09T01:46:40Z');
async function eachFile(directory: string, visit: (path: string) => Promise<void>): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = join(directory, entry.name);
    if (entry.isDirectory()) await eachFile(child, visit); else await visit(child);
  }
}
const backdate = (directory: string) => eachFile(directory, (path) => utimes(path, OLD_MTIME, OLD_MTIME));
async function touchedFiles(directory: string): Promise<string[]> {
  const touched: string[] = [];
  await eachFile(directory, async (path) => { if ((await stat(path)).mtimeMs !== OLD_MTIME.getTime()) touched.push(path.slice(directory.length + 1)); });
  return touched.sort();
}

async function withFeed<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'tema-test-'));
  console.log = () => undefined;
  try {
    return await run(directory);
  } finally {
    console.log = realLog;
    await rm(directory, { recursive: true, force: true });
  }
}

const feedConfig = (directory: string, extra: Record<string, string> = {}) =>
  readUpdaterConfig({ REQUEST_SLEEP: '0', MAX_RETRIES: '1', CONCURRENCY: '2', EDGAR_FALLBACK: 'false', ...extra }, directory);
const readIndex = async (directory: string) => JSON.parse(await readFile(join(directory, 'index.json'), 'utf8'));
const readMeta = async (directory: string, ticker: string) => JSON.parse(await readFile(join(directory, 'funds', ticker, 'meta.json'), 'utf8'));

// ===========================================================================
describe('controls', () => {
  test('precedence: file < advanced < nonblank input < env, brand and legacy aliases', () => {
    const c = resolveControls({ CONCURRENCY: 2, TICKERS: 'VOLT' }, { CONCURRENCY: 3, TICKERS: 'WELD' }, { CONCURRENCY: '4', TICKERS: '' }, { CONCURRENCY: '5' });
    expect([c.CONCURRENCY, c.TICKERS]).toEqual(['5', 'WELD']);
    expect(resolveControls({ CONCURRENCY: 2 }, { CONCURRENCY: 3 }, { CONCURRENCY: '4' }).CONCURRENCY).toBe('4');
    expect(resolveControls({ TICKERS: 'VOLT' }, {}, { TICKERS: '' }).TICKERS).toBe('VOLT');
    expect(resolveControls({ TICKERS: 'VOLT' }, { TICKERS: '' }, { TICKERS: '' }).TICKERS).toBe('');
    expect(resolveControls({ TICKERS: 'VOLT' }, {}, {}, { TICKERS: '' }).TICKERS).toBe('');
    expect(resolveControls({ SKIP_YAHOO: true }, {}, {}, { SKIP_YAHOO: 'false' }).SKIP_YAHOO).toBe('false');
    expect(resolveControls({ MAX_FETCHES: 0 }, {}, {}, { TEMA_LIMIT: '7' }).MAX_FETCHES).toBe('7');
    expect(resolveControls({ CATEGORY: '' }, {}, {}, { ASSET_CLASS: 'Equity' }).CATEGORY).toBe('Equity');
  });

  test('strict validation: bad range, HISTORY_RANGE, MAX_RETRIES < 1, unknown keys, non-scalars, CR/LF/NUL', () => {
    for (const value of [
      { UNKNOWN: 1 }, { SEC_UA: 'x\nEVIL=yes' }, { SEC_UA: 'x\rfoo' }, { SEC_UA: 'x\0bad' }, { CONCURRENCY: 0 }, { MAX_RETRIES: 0 },
      { MAX_RETRIES: -1 }, { MAX_FETCHES: 1.5 }, { REQUEST_SLEEP: '-1' }, { VERBOSE: 'maybe' }, { USE_SYSTEM_CA: 'maybe' },
      { SKIP_YAHOO: 'maybe' }, { AUM: '1:2:3' }, { TER: '2:1' }, { TER: '0.2' }, { HISTORY_RANGE: '10d' }, { TICKERS: ['VOLT'] }, null, [],
    ]) {
      expect(() => resolveControls(value)).toThrow();
      if (value && !Array.isArray(value)) expect(() => resolveControls({}, value)).toThrow();
    }
    expect(() => resolveControls({}, {}, {}, { MAX_RETRIES: '0' })).toThrow();
    expect(() => readUpdaterConfig({ TER: '1:0.1' })).toThrow('minimum exceeds maximum');
    expect(() => readUpdaterConfig({ AUM: 'many' })).toThrow();
  });

  test('config file: keys equal CONTROL_NAMES and --help, values are strings, the scheduled path equals the defaults', async () => {
    expect(Object.keys(configFile).sort()).toEqual([...CONTROL_NAMES].sort());
    for (const value of Object.values(configFile)) expect(typeof value).toBe('string');
    expect(resolveControls(configFile, {}, {})).toEqual(configFile);
    const help = updaterHelpText();
    for (const name of CONTROL_NAMES) {
      const tenor = name.match(/^(PERFORMANCE|TOTAL_RETURN)_(YTD|1Y|3Y|5Y|10Y)$/);
      expect(help).toContain(tenor ? `${tenor[1]}_{YTD,1Y,3Y,5Y,10Y}` : name);
    }
    const config = readUpdaterConfig(resolveControls(configFile));
    expect(config).toMatchObject({
      maxFetches: 0, requestSleepSeconds: 1, concurrency: 2, maxRetries: 2, holdingsPageSize: 250,
      historyPageSize: 1000, historyRange: 'max', edgarFallback: true, skipYahoo: false, tickers: [],
    });
    expect(config.outputDir.endsWith('api/tema')).toBe(true);
    expect((await runtimeControls({ TICKERS: 'VOLT', REQUEST_SLEEP: '0' })).TICKERS).toBe('VOLT');
    expect((await runtimeControls({})).HISTORY_PAGE_SIZE).toBe('1000');
  });

  test('SEC_UA defaults to the daggerok contact, a protected value wins and the console line is redacted', () => {
    expect(configFile.SEC_UA).toBe('');
    expect(readUpdaterConfig({}).secUserAgent).toBe(configFile.SEC_UA);
    expect(resolveControls(configFile, { SEC_UA: 'adv' }, { SEC_UA: 'in' }, { SEC_UA: 'protected' }).SEC_UA).toBe('protected');
    const lines: string[] = [];
    console.log = (...values: unknown[]) => { lines.push(values.map(String).join(' ')); };
    printUpdaterConfig(readUpdaterConfig({}));
    expect(lines.join('\n')).toContain('[ config    ] Tema ETFs updater:');
    expect(lines.join('\n')).not.toContain('gmail.com');
  });
  test('cli flags set their env vars', () => { expect(cliFlags(['-l', '3', '-p', '2']).env).toEqual({ MAX_FETCHES: '3', CONCURRENCY: '2' }); expect(CLI_FLAGS_HELP).toContain('--limit'); expect(CLI_FLAGS_HELP).toContain('for tests'); });
});

describe('controls 2', () => {
  test('env aliases, ticker/category lists, AUM presets, return ranges and the output directory', () => {
    const config = readUpdaterConfig({
      TEMA_LIMIT: '5', REQUEST_SLEEP: '0.25', CONCURRENCY: '3', MAX_RETRIES: '1', TICKERS: 'volt, army;DSPY', CATEGORY: 'equity, fixed income',
      AUM: 'micro', TER: ':0.75', DIVIDEND_YIELD: '1.5:', SEC_YIELD: ':5', PERFORMANCE_YTD: '-2:25', TOTAL_RETURN_3Y: '10:',
      EDGAR_FALLBACK: 'off', SKIP_YAHOO: 'true', HOLDINGS_PAGE_SIZE: '100', HISTORY_PAGE_SIZE: '365', HISTORY_RANGE: '5y',
    }, 'isolated/api/tema');
    expect(config).toMatchObject({
      maxFetches: 5, requestSleepSeconds: 0.25, concurrency: 3, maxRetries: 1, tickers: ['VOLT', 'ARMY', 'DSPY'],
      categories: ['equity', 'fixed income'], aumRange: { min: 10_000_000, max: 300_000_000 }, terRange: { min: null, max: 0.75 },
      dividendYieldRange: { min: 1.5, max: null }, secYieldRange: { min: null, max: 5 }, performanceRanges: { YTD: { min: -2, max: 25 } },
      totalReturnRanges: { '3Y': { min: 10, max: null } }, edgarFallback: false, skipYahoo: true, holdingsPageSize: 100,
      historyPageSize: 365, historyRange: '5y',
    });
    expect(config.outputDir.endsWith('/isolated/api/tema')).toBe(true);
    const preset = (aum: string) => readUpdaterConfig({ AUM: aum }).aumRange;
    expect(preset('nano')).toMatchObject({ min: null, max: 10_000_000 });
    expect(preset('large')).toMatchObject({ min: 10_000_000_000, max: null });
  });

  test('range filters are inclusive, accept zero and negatives, and exclude unknown values', () => {
    const config = readUpdaterConfig({ TICKERS: 'VOLT DSPY', CATEGORY: 'equity', AUM: '10M:1B', TER: '0:0.75' });
    expect(passesRange(0, { min: 0, max: null, source: '0:' })).toBe(true);
    expect(passesRange(-1, { min: -1, max: 0, source: '-1:0' })).toBe(true);
    expect(passesRange(null, { min: 0, max: 1, source: '0:1' })).toBe(false);
    expect(passesFundFilters({ ticker: 'VOLT', category: 'Equity', aumValue: 100_000_000, terValue: 0.75 }, config)).toBe(true);
    expect(passesFundFilters({ ticker: 'ARMY', category: 'Equity', aumValue: 100_000_000, terValue: 0.5 }, config)).toBe(false);
    expect(passesFundFilters({ ticker: 'VOLT', category: 'Equity', aumValue: null, terValue: 0.5 }, config)).toBe(false);
    const metricConfig = readUpdaterConfig({ TICKERS: 'VOLT', CATEGORY: 'equity', AUM: '500M:1B', TOTAL_RETURN_1Y: '10:' });
    expect(passesStaticFundFilters({ ticker: 'DSPY' }, 'Equity', metricConfig)).toBe(false);
    const filter = filterFundFromIndex({
      ticker: 'VOLT', category: 'Equity', aumValue: 734149760, terValue: 0.75,
      metrics: { ytd: 4, tr1y: 18, tr3y: 42, tr5y: null, tr10y: null, dividendYield: 1.2, secYield: null },
      returns: { monthEnd: { asOfDate: 'Sep 29 2026', ytd: 4, yr1: 18, yr3: 12, yr5: null, yr10: null } },
    });
    expect(passesFundFilters(filter, metricConfig)).toBe(true);
    expect(passesFundFilters({ ...filter, aumValue: 200_000_000 }, metricConfig)).toBe(false);
  });

  test('MAX_FETCHES rotates after the saved cursor, explicit tickers ignore it, 0 means a full run', () => {
    const funds = ['ARMY', 'CANC', 'DICE', 'DSPY'].map((ticker) => ({ ticker }));
    const tickers = (...args: Parameters<typeof selectUpdateBatch>) => selectUpdateBatch(...args).map((fund) => fund.ticker);
    expect(tickers(funds, 'CANC', 2)).toEqual(['DICE', 'DSPY']);
    expect(tickers(funds, 'DSPY', 2)).toEqual(['ARMY', 'CANC']);
    expect(tickers(funds, 'CANC', 1, ['DSPY', 'ARMY'])).toEqual(['ARMY']);
    expect(tickers(funds, 'DSPY', 0)).toEqual(['ARMY', 'CANC', 'DICE', 'DSPY']);
  });

  test('USE_SYSTEM_CA: auto by default, restart only on certificate errors, never for false or an active store', async () => {
    expect(resolveControls(configFile).USE_SYSTEM_CA).toBe('auto');
    for (const mode of ['auto', 'true', 'false', 'TRUE', 'Auto']) expect(resolveControls({}, { USE_SYSTEM_CA: mode }).USE_SYSTEM_CA).toBe(mode.toLowerCase());
    expect(isCertError({ code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' })).toBe(true);
    expect(isCertError(new Error('fetch failed', { cause: new Error('self-signed certificate in certificate chain') }))).toBe(true);
    expect(isCertError({ code: 'ECONNRESET' })).toBe(false);

    console.error = () => undefined;
    let calls = 0;
    const reexec = (() => { calls += 1; return undefined as never; });
    installSystemCa('false', reexec, false);
    installSystemCa('auto', reexec, true);
    installSystemCa('true', reexec, true);
    expect(globalThis.fetch).toBe(realFetch);
    expect(calls).toBe(0);
    installSystemCa('true', reexec, false);
    expect(calls).toBe(1);
    globalThis.fetch = (async () => { throw new Error('unable to get local issuer certificate'); }) as unknown as typeof fetch;
    installSystemCa('auto', reexec, false);
    await globalThis.fetch('https://example.invalid');
    expect(calls).toBe(2);
    globalThis.fetch = (async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch;
    installSystemCa('auto', reexec, false);
    await expect(globalThis.fetch('https://example.invalid')).rejects.toThrow('ECONNRESET');
    expect(calls).toBe(2);
  });
});

// ===========================================================================
describe('parsing', () => {
  test('CSV reader supports CRLF, quoted commas, doubled quotes, embedded newlines and a BOM, and rejects an open quote', () => {
    expect(parseCsv('﻿name,value\r\n"ACME, Inc.","said ""hello"""\r\n"line one\nline two",0\r\n')).toEqual([
      ['name', 'value'], ['ACME, Inc.', 'said "hello"'], ['line one\nline two', '0'],
    ]);
    expect(() => parseCsv('name,value\n"unfinished,1')).toThrow('unterminated');
    expect(decodeTemaCsv(new Uint8Array([0x8e]), 'text/csv; charset=x-macroman')).toBe('é');
  });

  test('catalog keeps unique ticker routes with descriptive names, the CSV link keeps its query and rejects foreign links', () => {
    const html = `<a href="/about-us">About Us</a><a href="https://temaetfs.com/volt">VOLT</a><a href="https://temaetfs.com/volt">VOLT Electrification ETF</a>
      <a href="/dice">DICE</a><a href="/dice">DICE (NEW) Trading &amp; Prediction Markets ETF</a><a href="/prvt">PRVT</a><a href="/funds">ETF list</a><a href="/education">ETF Education</a>`;
    expect(parseTemaCatalog(html)).toEqual([
      { ticker: 'DICE', name: 'DICE Trading & Prediction Markets ETF', fundPage: 'https://temaetfs.com/dice' },
      { ticker: 'PRVT', name: 'PRVT', fundPage: 'https://temaetfs.com/prvt' },
      { ticker: 'VOLT', name: 'VOLT Electrification ETF', fundPage: 'https://temaetfs.com/volt' },
    ]);
    expect(findTemaHoldingsCsvUrl('<a href="https://temaetfs.com/hubfs/Website/Holdings/VOLT-holdings-09292026.csv?v=68473&amp;temaHoldingsCacheBuster=1">Download Holdings (CSV)</a>', 'VOLT', 'https://temaetfs.com/volt'))
      .toBe('https://temaetfs.com/hubfs/Website/Holdings/VOLT-holdings-09292026.csv?v=68473&temaHoldingsCacheBuster=1');
    expect(() => findTemaHoldingsCsvUrl('<a href="https://example.com/VOLT.csv">CSV</a>', 'VOLT', 'https://temaetfs.com/volt')).toThrow('no official daily holdings CSV');
    expect(() => findTemaHoldingsCsvUrl('<a href="/hubfs/Website/Holdings/ARMY-holdings-01012026.csv">CSV</a>', 'VOLT', 'https://temaetfs.com/volt')).toThrow('no official daily holdings CSV');
  });

  test('holdings CSV maps into the shared contract, keeps real zero and negative numbers, ignores unknown columns', () => {
    const parsed = parseTemaHoldingsCsv(holdingsFixture);
    expect([parsed.asOfDate, parsed.totalRows]).toEqual(['2026-09-29', 3]);
    expect(parsed.rows[0]).toEqual({
      Name: 'BEL FUSE INC', Ticker: 'BELFB', Identifier: '077347300', Weight: '6.71', 'Market Value': '48804958.64', 'Shares Held': '199922',
      'Asset Category': 'Information Technology', Country: 'United States', Sector: 'Information Technology', Cash: 'No',
    });
    const reordered = parseTemaHoldingsCsv([
      'sector,percent_of_nav,custom,proper_name,is_cash,market_value,holdings_date,ticker,cusip,country,shares',
      'Cash,-0.0005,ignored,CASH COLLATERAL,1,0,2026-09-29,,CASH,United States,-2',
      ',,,,,,,,,,',
    ].join('\n'));
    expect(reordered.totalRows).toBe(1);
    expect(reordered.rows[0]).toMatchObject({ Name: 'CASH COLLATERAL', Ticker: '', Identifier: 'CASH', Weight: '-0.05', 'Market Value': '0', 'Shares Held': '-2', Cash: 'Yes' });
    expect(() => parseTemaHoldingsCsv('ticker,proper_name\nVOLT,Tema')).toThrow('missing required columns');
    expect(() => parseTemaHoldingsCsv(holdingsFixture.replaceAll('2026-09-29', 'not-a-date'))).toThrow('no valid holdings_date');
  });

  test('holdings guard: header-only, renamed weight column, broken weights, a bad weight sum and a halved sheet are rejected', () => {
    const headers = ['Name', 'Ticker', 'Weight'];
    const rows = [{ Name: 'A', Ticker: 'A', Weight: '60%' }, { Name: 'B', Ticker: 'B', Weight: '40%' }];
    expect(holdingsGuard(headers, rows, 2)).toBeNull();
    expect(holdingsGuard(headers, [['A', 'A', '60'], ['B', 'B', '40']], null)).toBeNull();
    expect(holdingsGuard([], [], 0)).toBeNull(); // nothing published before: an empty sheet is honest
    expect(holdingsGuard(headers, [], 505)).toContain('no holdings rows');
    expect(holdingsGuard(['Name', 'Ticker', 'Wt'], rows, 2)).toContain('no weight column');
    expect(holdingsGuard(headers, rows.map((row) => ({ ...row, Weight: '6\u200B0' })), 2)).toContain('numeric weight');
    const allocation = [{ Name: 'Cash&Collateral', Ticker: '-', Weight: '100' }, { Name: 'Equities', Ticker: '-', Weight: '476' }];
    expect(holdingsGuard(headers, allocation, 2)).toContain('outside 50..150');
    expect(holdingsGuard(headers, allocation, 2, ['sum'])).toBeNull();
    expect(holdingsGuard(headers, rows, 5)).toContain('less than half');
  });

  test('fund page: official details and price blocks, heading fallback, ticker mismatch is rejected', () => {
    expect(parseTemaFundPage(fundPageFixture, 'VOLT', 'VOLT Electrification ETF')).toEqual({
      ticker: 'VOLT', name: 'VOLT Electrification ETF', cusip: '87975E834', inceptionDate: 'Dec 03 2024', ter: '0.75%', terValue: 0.75,
      aum: '$734,149,760', aumValue: 734149760, exchange: 'Nasdaq', sharesOutstanding: 20500000, holdingsCount: 27, nav: '$35.81', navValue: 35.81,
      closePrice: '$35.85', closePriceValue: 35.85, premiumDiscount: '0.11%', premiumDiscountValue: 0.11, asOfDate: 'Sep 29 2026',
    });
    expect(parseTemaFundPage(fundPageFixture, 'VOLT', 'VOLT').name).toBe('Tema Electrification ETF');
    expect(() => parseTemaFundPage(fundPageFixture, 'ARMY')).toThrow('fund page identifies itself as VOLT');
  });
});

describe('parsing 2', () => {
  test.each([
    ['2026-09-29', '2026-09-29'], ['09/29/2026', '2026-09-29'], ['12/03/24', '2024-12-03'], ['09292026', '2026-09-29'],
    ['Sep 30 2026', '2026-09-30'], ['September 29, 2026', '2026-09-29'], ['2026-02-30', ''], ['', ''],
  ])('date %s -> %s', (input, expected) => {
    expect(normalizeTemaDate(input)).toBe(expected);
  });

  test('Yahoo chart: close, adjusted close, metadata and dividends; rows without a close are skipped', () => {
    const chart = parseYahooChart({ chart: { result: [{
      meta: { longName: 'VOLT ETF', exchangeName: 'Nasdaq', currency: 'USD', regularMarketPrice: 12.345, regularMarketTime: epoch('2026-09-29'), firstTradeDate: epoch('2024-12-03') },
      timestamp: [epoch('2026-09-26'), epoch('2026-09-28'), epoch('2026-09-29')],
      indicators: { quote: [{ close: [10.12345678, null, 12.345678], volume: [100, 200, 300] }], adjclose: [{ adjclose: [10.124, 50, 12.349] }] },
      events: { dividends: { '1788220800': { date: epoch('2026-09-01'), amount: 0.125 } } },
    }] } });
    expect([chart.longName, chart.exchangeName, chart.currency]).toEqual(['VOLT ETF', 'Nasdaq', 'USD']);
    expect(chart.days).toEqual([
      { date: '2026-09-26', close: 10.123457, adjClose: 10.124, volume: 100 },
      { date: '2026-09-29', close: 12.345678, adjClose: 12.349, volume: 300 },
    ]);
    expect(chart.dividends).toEqual([{ date: '2026-09-01', amount: 0.125 }]);
    expect(() => parseYahooChart({ chart: { result: [] } })).toThrow('empty result');
    expect(yahooHistoryRows(chart).map((row) => row.Date)).toEqual(['Sep 26 2026', 'Sep 29 2026']);
    expect(yahooDistributionRows(chart)).toEqual([['09/01/2026', '0.125']]);
  });

  test('dates: month-name, U.S. and compact dates are the same calendar day in every time zone', () => {
    for (const tz of ['Asia/Tokyo', 'America/Los_Angeles', 'UTC']) {
      process.env.TZ = tz;
      expect(['Oct 24, 2026', 'October 24 2026', '24 Oct 2026', '10/24/2026', '10/24/26', '2026-10-24', '10242026'].map((raw) => normalizeTemaDate(raw))).toEqual(Array(7).fill('2026-10-24'));
      expect(normalizeTemaDate('not a date')).toBe('');
    }
  });

  test('SEC EDGAR fallback (shared nport-reader): ticker map, N-PORT sheet with empty missing numbers, no derivative identifiers, tickers only for U.S. equities', () => {
    const map = parseSecFundTickers({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [[1944285, 'S000088946', 'C000259059', 'VOLT'], [1944285, 'S000078298', 'C000239058', 'RSHO']] });
    expect(map.get('VOLT')).toEqual({ cik: '0001944285', seriesId: 'S000088946', classId: 'C000259059' });
    const xml = `<edgarSubmission><genInfo><seriesName>Tema Electrification ETF</seriesName><seriesId>S000088946</seriesId><repPdDate>2026-05-31</repPdDate></genInfo><fundInfo><netAssets>734149760.5</netAssets></fundInfo>
<invstOrSecs><invstOrSec><name>MERCK &amp; CO INC</name><cusip>58933Y105</cusip><identifiers><isin value="US58933Y1055"/></identifiers><balance>37710468.00000000</balance><curCd>USD</curCd><valUSD>5541249108.24</valUSD><pctVal>4.91</pctVal><assetCat>EC</assetCat></invstOrSec>
<invstOrSec><name>UNITED STATES TREASURY NOTE</name><cusip>91282CJL6</cusip><identifiers><ticker value="T"/></identifiers><balance>1000000</balance><curCd>USD</curCd><valUSD>990000</valUSD><assetCat>DBT</assetCat><debtSec><maturityDt>2028-01-31</maturityDt><annualizedRt>3.5</annualizedRt></debtSec></invstOrSec>
<invstOrSec><name>DJIA MINI E-CBOT</name><cusip>000000000</cusip><identifiers><other otherDesc="Bloomberg Identifier" value="BBG01VKPGXL9"/></identifiers><curCd>USD</curCd><valUSD>4913771.74</valUSD><pctVal>0.005</pctVal><assetCat>DE</assetCat><derivativeInfo><futrDeriv derivCat="FUT"><descRefInstrmnt><otherRefInst><identifiers><cusip value="78462F103"/><ticker value="SPY"/></identifiers></otherRefInst></descRefInstrmnt></futrDeriv></derivativeInfo></invstOrSec></invstOrSecs></edgarSubmission>`;
    const filing = parseNportFiling(xml);
    expect([filing.seriesId, filing.repPdDate, filing.netAssets, filing.positions.length]).toEqual(['S000088946', '2026-05-31', 734_149_760.5, 3]);
    const rows = temaNportRows(filing, nportTickers(filing.positions, parseSecCompanyNames({ 0: { ticker: 'MRK', title: 'Merck & Co., Inc.' }, 1: { ticker: 'T', title: 'AT&T INC.' } })));
    expect(rows[0]).toEqual({ Name: 'MERCK & CO INC', Ticker: 'MRK', Identifier: '58933Y105', Weight: '4.91', 'Market Value': '5541249108.24', 'Shares Held': '37710468', 'Asset Category': 'EC', Country: '', Sector: '', Cash: '' });
    // the Treasury note keeps no ticker (a bond is no "T" for AT&T) and an empty weight, never 0; the future keeps its own id, not SPY's
    expect(rows.slice(1).map((row) => [row.Ticker, row.Identifier, row.Weight])).toEqual([['', '91282CJL6', ''], ['', 'BBG01VKPGXL9', '0.005']]);
  });

  test('N-PORT identity: WELD reads the series SEC still lists as RSHO, a fund with no series id is matched by its Tema series name', async () => {
    expect([temaSeriesName('DICE', 'DICE Trading & Prediction Markets ETF'), temaSeriesName('ICOM', 'Tema Commodity Income ETF')]).toEqual(['Tema Trading & Prediction Markets ETF', 'Tema Commodity Income ETF']);
    const doc = (seriesId: string, seriesName: string) => `<edgarSubmission><genInfo><seriesName>${seriesName}</seriesName><seriesId>${seriesId}</seriesId><repPdDate>2026-05-31</repPdDate></genInfo><invstOrSec><name>A CO</name><cusip>111111111</cusip><pctVal>100</pctVal><assetCat>EC</assetCat></invstOrSec></edgarSubmission>`;
    const filings: Record<string, string> = {
      '000119312526000003': doc('S000078299', 'Tema Oncology ETF'),
      '000119312526000002': doc('S000078298', 'Tema U.S. Manufacturing & Reshoring ETF'),
      '000119312526000001': doc('S000999999', 'Tema Trading & Prediction Markets ETF'),
    };
    const accessions = ['0001193125-26-000003', '0001193125-26-000002', '0001193125-26-000001'];
    const json = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    const urls: string[] = [];
    const fetchImpl: FetchFunction = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url === SEC_COMPANY_TICKERS_MF_URL) return json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [[1944285, 'S000078298', 'C000239058', 'RSHO'], [1944285, 'S000078299', 'C000239059', 'CANC']] });
      if (url.includes('/submissions/CIK0001944285.json')) return json({ cik: '1944285', filings: { recent: { form: accessions.map(() => 'NPORT-P'), accessionNumber: accessions, filingDate: accessions.map(() => '2026-07-29'), reportDate: accessions.map(() => '2026-05-31') } } });
      if (url.includes('browse-edgar') && url.includes('S000078298')) return new Response(`<feed><entry><filing-type>NPORT-P</filing-type><accession-number>${accessions[1]}</accession-number><filing-date>2026-07-29</filing-date><filing-href>https://www.sec.gov/Archives/edgar/data/1944285/000119312526000002/index.htm</filing-href></entry></feed>`, { status: 200 });
      const folder = Object.keys(filings).find((key) => url.includes(`/1944285/${key}/primary_doc.xml`));
      return folder ? new Response(filings[folder], { status: 200 }) : new Response('missing', { status: 404 });
    };
    const client = createPacedHttpClient({ gate: { pace: async () => undefined }, retries: 0, userAgent: 'test', fetchImpl });
    resetSecState();
    const weld = await readTemaNport({ ticker: 'WELD', name: 'WELD U.S. Manufacturing & Reshoring ETF' }, null, client);
    expect('filing' in weld ? [weld.filing.seriesId, weld.candidate.accession] : weld).toEqual(['S000078298', accessions[1]]);
    expect(urls.some((url) => url.includes('browse-edgar') && url.includes('CIK=S000078298'))).toBe(true);
    const dice = await readTemaNport({ ticker: 'DICE', name: 'DICE Trading & Prediction Markets ETF' }, { asOfDate: '2026-10-22', totalRows: 39 }, client);
    expect(dice).toEqual({ problem: 'DICE: N-PORT 2026-05-31 is not newer than the published holdings (2026-10-22)' });
    const fresh = await readTemaNport({ ticker: 'DICE', name: 'DICE Trading & Prediction Markets ETF' }, null, client);
    expect('filing' in fresh ? fresh.filing.seriesName : fresh).toBe('Tema Trading & Prediction Markets ETF');
  });
});

// ===========================================================================
describe('metrics', () => {
  test('total returns and indicated yield derive from dated adjusted closes; unreachable horizons stay null', () => {
    const day = (date: string, close: number) => ({ date, close, adjClose: close, volume: 1 });
    const days = [day('2024-12-31', 80), day('2025-01-02', 81), day('2025-06-30', 90), day('2025-09-29', 95), day('2025-12-31', 100), day('2026-01-02', 101), day('2026-06-30', 110), day('2026-09-29', 120)];
    const dividends = [{ date: '2025-10-01', amount: 1 }, { date: '2026-04-01', amount: 1 }, { date: '2026-09-01', amount: 1 }];
    const result = deriveTemaMetrics({ days, dividends, currency: 'USD', exchangeName: 'Nasdaq', longName: 'VOLT', regularMarketPrice: 120, regularMarketTime: null, firstTradeDate: null });
    expect([result.metrics.ytd, result.metrics.tr1y, result.metrics.cagr3y, result.dividendYield]).toEqual([20, 26.32, null, 2.5]);
    expect(result.latestDividend).toEqual({ date: '2026-09-01', amount: 1 });
    expect(result.frequency).toEqual({ frequency: 'Semi-annually', paymentsPerYear: 2 });
    expect([result.monthEnd.asOfDate, result.quarterEnd.asOfDate]).toEqual(['Jun 30 2026', 'Jun 30 2026']);
  });

  test('bad first days are no base for a return, an unadjusted split leaves no return since inception (CANC, review B-21)', () => {
    const day = (date: string, close: number) => ({ date, close, adjClose: close, volume: 1 });
    const derive = (days: ReturnType<typeof day>[]) => deriveTemaMetrics({ days, dividends: [], currency: 'USD', exchangeName: 'Nasdaq', longName: 'CANC', regularMarketPrice: null, regularMarketTime: null, firstTradeDate: null }).metrics;
    const good = [day('2023-08-16', 20), day('2023-08-17', 20), day('2024-08-16', 25), day('2025-08-16', 30)];
    expect(derive([day('2023-08-14', 3.64), day('2023-08-15', 3.04), ...good])).toEqual(derive(good));
    expect(derive(good).siAnn).toBe(22.46);
    const split = derive([day('2023-08-16', 200), day('2024-02-16', 250), day('2024-02-20', 25), day('2024-08-16', 25), day('2025-08-16', 30)]);
    expect([split.tr1y, split.siAnn]).toEqual([20, null]);
  });

  test('a young fund and absent dividends give null, never 0; since-inception needs a year of history', () => {
    const young = deriveTemaMetrics(parseYahooChart(dailyChart('2026-09-01', 29)));
    expect([young.metrics.tr1y, young.metrics.tr3y, young.metrics.tr5y, young.metrics.tr10y, young.metrics.cagr3y, young.dividendYield]).toEqual([null, null, null, null, null, null]);
    expect(young.frequency.frequency).toBe('Unknown');
    const sinceInception = (days: number) => deriveTemaMetrics(parseYahooChart(dailyChart('2025-10-01', days))).monthEnd.sinceInception;
    expect(sinceInception(300)).toBeNull();
    expect(sinceInception(420)).not.toBeNull();
    const tiny = parseYahooChart({ chart: { result: [{ meta: {}, timestamp: [epoch('2025-12-31'), epoch('2026-09-30')], indicators: { quote: [{ close: [0.0041, 0.0049] }], adjclose: [{ adjclose: [0.0041, 0.0049] }] } }] } });
    expect(deriveTemaMetrics(tiny).monthEnd.ytd).toBe(19.51);
  });

  test('returnsBasis is never empty and travels with an ISO performanceAsOf (or null), same keys on every row', () => {
    expect(RETURNS_BASIS).toMatch(/Yahoo/);
    expect([isoFromDateLabel('Sep 30 2026'), isoFromDateLabel('Feb 31 2026'), isoFromDateLabel(''), isoFromDateLabel(undefined)]).toEqual(['2026-09-30', null, null, null]);
    expect(withReturnsContract({ ytd: null, returnsBasis: '-', performanceAsOf: 'Sep 30 2026' })).toEqual({ ytd: null, dividendYieldBasis: null, returnsBasis: RETURNS_BASIS, performanceAsOf: null });
    expect(Object.keys(withReturnsContract({ performanceAsOf: '2026-09-30', returnsBasis: 'x', ytd: 1 }))).toEqual(['ytd', 'dividendYieldBasis', 'returnsBasis', 'performanceAsOf']);
    const fund = { ticker: 'NEW', name: 'New ETF', fundPage: 'https://temaetfs.com/new' };
    const young = indexFundFromMeta(fund, { returns: { monthEnd: { asOfDate: 'Sep 30 2026', yr1: null, ytd: 1.5 } } });
    expect(young.metrics).toMatchObject({ ytd: 1.5, tr1y: null, tr3y: null, performanceAsOf: '2026-09-30', returnsBasis: RETURNS_BASIS });
    expect(indexFundFromMeta(fund, {}).metrics).toMatchObject({ performanceAsOf: null, returnsBasis: RETURNS_BASIS });
    const blank = minimalIndexFund(fund, { metrics: { ytd: 3 } });
    expect(blank.metrics).toMatchObject({ ytd: 3, tr1y: null, returnsBasis: RETURNS_BASIS, performanceAsOf: null });
    expect(Object.keys(blank.metrics as object)).toEqual(Object.keys(minimalIndexFund(fund).metrics as object));
    expect(Object.keys(blank.metrics as object)).toEqual(['ytd', 'tr1y', 'tr3y', 'tr5y', 'tr10y', 'cagr3y', 'cagr5y', 'cagr10y', 'siAnn', 'dividendYield', 'dividendYieldText', 'secYield', 'secYieldText', 'dividendYieldBasis', 'returnsBasis', 'performanceAsOf']);
  });
});

describe('metrics 2', () => {
  test('a fund younger than one year publishes no 1y, 3y or since-inception return, whatever the history reaches back to', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), { issuer: issuerFor(['VOLT'], { inception: '06/01/26' }), yahoo: yahooFor(dailyChart('2023-01-01', 1370)), sec: downClient });
      const row = (await readIndex(directory)).funds[0];
      expect([row.metrics.ytd === null, row.metrics.tr1y, row.metrics.cagr3y, row.metrics.siAnn, row.returns.monthEnd.yr1, row.metrics.performanceAsOf]).toEqual([false, null, null, null, null, '2026-09-30']);
    });
  });

  test('dividendYieldBasis: computed-trailing-12m exactly when the yield exists, null otherwise, kept with the yield on every row kind', () => {
    const fund = { ticker: 'NEW', name: 'New ETF', fundPage: 'https://temaetfs.com/new' };
    const day = (date: string, close: number) => ({ date, close, adjClose: close, volume: 1 });
    const chart = (dividends: { date: string; amount: number }[]) => ({ days: [day('2026-01-02', 100), day('2026-09-29', 120)], dividends, currency: 'USD', exchangeName: 'Nasdaq', longName: 'X', regularMarketPrice: 120, regularMarketTime: null, firstTradeDate: null });
    expect(deriveTemaMetrics(chart([{ date: '2026-09-01', amount: 1.2 }])).metrics).toMatchObject({ dividendYield: 1, dividendYieldBasis: 'computed-trailing-12m' });
    expect(deriveTemaMetrics(chart([])).metrics).toMatchObject({ dividendYield: null, dividendYieldBasis: null });
    expect(deriveTemaMetrics(parseYahooChart(dailyChart('2026-09-01', 29))).metrics).toMatchObject({ dividendYield: null, dividendYieldBasis: null });
    expect(dividendYieldBasisFor(null, 'indicated')).toBeNull();
    expect(dividendYieldBasisFor(1.5)).toBe('computed-trailing-12m');
    expect(dividendYieldBasisFor(1.5, 'bogus')).toBe('computed-trailing-12m');
    const rebuilt = indexFundFromMeta(fund, { yields: { dividendYield: 2.1, dividendYieldBasis: 'computed-trailing-12m' } });
    const legacy = indexFundFromMeta(fund, { yields: { dividendYield: 2.1 } });
    const empty = indexFundFromMeta(fund, {});
    expect([rebuilt.metrics, legacy.metrics, empty.metrics].map((m) => (m as Record<string, unknown>).dividendYieldBasis)).toEqual(['computed-trailing-12m', 'computed-trailing-12m', null]);
    const retained = minimalIndexFund(fund, { metrics: { dividendYield: 3, dividendYieldBasis: 'computed-trailing-12m' } });
    const placeholder = minimalIndexFund(fund);
    expect([(retained.metrics as Record<string, unknown>).dividendYieldBasis, (placeholder.metrics as Record<string, unknown>).dividendYieldBasis]).toEqual(['computed-trailing-12m', null]);
    expect(Object.keys(rebuilt.metrics as object)).toEqual(Object.keys(placeholder.metrics as object));
    expect(Object.keys(retained.metrics as object)).toEqual(Object.keys(empty.metrics as object));
  });

  test('meta and index rows carry the official page fields with honest Yahoo/SEC provenance and net TER mapping', () => {
    const fund = { ticker: 'VOLT', name: 'VOLT Electrification ETF', fundPage: 'https://temaetfs.com/volt' };
    const chart = {
      exchangeName: 'Nasdaq', longName: 'VOLT ETF', currency: 'USD', regularMarketPrice: 35.85, regularMarketTime: null, firstTradeDate: null,
      days: [{ date: '2026-09-29', close: 35.85, adjClose: 35.84, volume: 1 }], dividends: [{ date: '2026-07-01', amount: 0.2 }, { date: '2026-09-01', amount: 0.25 }],
    };
    const meta = buildTemaFundMeta({
      fund, page: parseTemaFundPage(fundPageFixture, 'VOLT', fund.name),
      holdings: { pages: ['holdings/001.json'], pageSize: 250, totalRows: 27, asOfDate: '2026-09-29', source: 'Tema official daily CSV' },
      history: { pages: ['history/001.json'], pageSize: 1000, totalRows: 1, asOfDate: '2026-09-29', source: 'Yahoo Finance chart API' },
      chart, derived: deriveTemaMetrics(chart), holdingsDownloadUrl: 'https://temaetfs.com/hubfs/holdings.csv?cache=changing', nport: null, generatedAt: '2026-10-01T00:00:00.000Z',
    });
    expect(meta.source).toMatchObject({ yahooChart: 'https://query1.finance.yahoo.com/v8/finance/chart/VOLT', holdingsDownload: 'https://temaetfs.com/hubfs/holdings.csv' });
    expect(meta.expenseRatio).toMatchObject({ display: '0.75%', value: 0.75, gross: null, net: 0.75 });
    expect(meta.yields).toMatchObject({ secYield: null, dividendYield: 1.26 });
    const row = indexFundFromMeta(fund, meta);
    expect(row).toMatchObject({ ticker: 'VOLT', aumValue: 734149760, navValue: 35.81, closePriceValue: 35.85, holdings: 27, history: 1 });
    expect(Object.keys(row.metrics as object).slice(-2)).toEqual(['returnsBasis', 'performanceAsOf']);
    expect(row.metrics).toMatchObject({ returnsBasis: RETURNS_BASIS, performanceAsOf: '2026-09-29' });
  });

  test('month-name dates parse as UTC and date offsets clamp, in any machine time zone', () => {
    expect(shiftIsoDate('2024-02-29', -1, 0)).toBe('2023-02-28');
    expect(shiftIsoDate('2026-03-31', 0, -1)).toBe('2026-02-28');
    const script = `import { normalizeTemaDate, isoFromDateLabel } from ${JSON.stringify(new URL('./update-data.ts', pathToFileURL(__filename).href).href)};
      console.log(JSON.stringify([normalizeTemaDate('Sep 30 2026'), normalizeTemaDate('September 29, 2026'), isoFromDateLabel('Jun 04 2026'), new Date().getTimezoneOffset()]));`;
    for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const result = Bun.spawnSync([process.execPath, '-e', script], { env: { ...process.env, TZ: zone }, stdout: 'pipe', stderr: 'pipe' });
      const [first, second, third, offset] = JSON.parse(result.stdout.toString());
      expect([first, second, third]).toEqual(['2026-09-30', '2026-09-29', '2026-06-04']);
      expect(offset).not.toBe(0);
    }
  });
});

// ===========================================================================
describe('pipeline', () => {
  test('a run writes the static feed, a second identical run changes no byte, a failing provider keeps the fund', async () => {
    await withFeed(async (directory) => {
      const config = feedConfig(directory, { TICKERS: 'VOLT', EDGAR_FALLBACK: 'true' });
      let secRequests = 0;
      const sec = { fetch: async () => { secRequests += 1; return new Response('unexpected SEC request', { status: 403 }); } };
      const yahooUrls: string[] = [];
      const clients = { ...healthy(['VOLT']), yahoo: yahooFor(dailyChart('2026-09-01', 29), yahooUrls), sec };
      const first = await runUpdater(config, clients);
      expect(first).toMatchObject({ catalogCount: 1, selectedCount: 1, updatedCount: 1, failures: 0, holdings: 3, history: 29 });
      expect(secRequests).toBe(0);
      expect((await readIndex(directory)).funds[0]).toMatchObject({ ticker: 'VOLT', holdings: 3, history: 29, dataFile: './funds/VOLT/meta.json' });
      // the 52-week range keys from the published history pages (shared range-52w block)
      for (const row of (await readIndex(directory)).funds) expect(Object.keys(row.metrics)).toEqual(expect.arrayContaining(['week52Low', 'week52High', 'range52w', 'range52wClose', 'range52wAsOf', 'range52wSince', 'range52wBasis']));
      // the swing keys from the Yahoo daily closes (period1=0) of the fund the run updated (swing block)
      const SWING_KEYS = ['pctFrom52wHigh', 'athPrice', 'athDate', 'athBasis', 'pctFromAth', 'volatility1y', 'sigmaFromMean60d', 'high60d', 'low60d'];
      for (const row of (await readIndex(directory)).funds) expect(Object.keys(row.metrics).slice(-51, -42)).toEqual(SWING_KEYS);
      // the eight dividend keys of the dividends block follow them, read from the same Yahoo request (no extra one): exactly one per updated fund
      const DIVIDEND_KEYS = ['dividendRate', 'dividendGrowth', 'dividendGrowth3y', 'dividendGrowth5y', 'dividendStreak', 'dividendCut10y', 'paymentsPerYear', 'payFrequency'];
      for (const row of (await readIndex(directory)).funds) expect(Object.keys(row.metrics).slice(-42, -34)).toEqual(DIVIDEND_KEYS);
      // the 32 benchmark keys against SPY and QQQ (benchmark block) sit before the returns pair
      const BENCHMARK_KEYS = ['perf1y', 'perf3y', 'perf5y', 'perf10y', 'perfSi', 'maxDrawdown1y', 'maxDrawdown3y', 'maxDrawdown5y', 'maxDrawdown10y', 'vsSpy1y', 'vsSpy3y', 'vsSpy5y', 'vsSpy10y', 'beta1ySpy', 'corr1ySpy', 'upCapture3ySpy', 'downCapture3ySpy', 'relStrength3mSpy', 'stressReturnSpy', 'stressBasisSpy', 'vsQqq1y', 'vsQqq3y', 'vsQqq5y', 'vsQqq10y', 'beta1yQqq', 'corr1yQqq', 'upCapture3yQqq', 'downCapture3yQqq', 'relStrength3mQqq', 'stressReturnQqq', 'stressBasisQqq', 'benchmarkAsOf'];
      for (const row of (await readIndex(directory)).funds) expect(Object.keys(row.metrics).slice(-34, -2)).toEqual(BENCHMARK_KEYS);
      expect(yahooUrls.filter((url) => /chart\/VOLT\?period1=0&period2=\d+&interval=1d&includePrePost=false/.test(url))).toHaveLength(1);
      // the benchmark block adds exactly the SPY and the QQQ chart, no request per fund
      expect(yahooUrls.filter((url) => /chart\/[^?]+\?period1=0&period2=\d+&interval=1d&includePrePost=false/.test(url)).map((url) => /chart\/([^?]+)/.exec(url)![1]).sort()).toEqual(['QQQ', 'SPY', 'VOLT']);
      // dividendRate 0.25, one payment, the five growth keys and the frequency of a fund under a year old null (never 0)
      const dividendRow = (await readIndex(directory)).funds[0].metrics;
      expect(DIVIDEND_KEYS.map((key) => dividendRow[key])).toEqual([0.25, null, null, null, null, null, 1, null]);
      // the swing request's 300 mocked daily bars (the benchmarks answer the same ones): the year and longer horizons are null, perfSi is the price return since the first bar, beta against the same series is 1, the common date is the last bar
      expect([dividendRow.perf1y, dividendRow.perfSi, dividendRow.vsSpy1y, dividendRow.beta1ySpy, dividendRow.benchmarkAsOf]).toEqual([null, 14.95, null, 1, '2026-09-25']);
      const volt = (await readIndex(directory)).funds[0].metrics;
      expect([volt.athBasis, volt.athPrice, volt.high60d, volt.volatility1y]).toEqual(['daily closes since 2025-11-30', 22.99, 22.99, expect.any(Number)]);
      // 2026-09-25 is the last bar: 1W to 6M are covered, 1Y and longer are null; the highest close of every covered window is the last one
      const ranges = JSON.parse(await readFile(join(directory, 'ranges.json'), 'utf8'));
      expect([ranges.windows, ranges.counts, Object.keys(ranges.ranges)]).toEqual([['1W', '1M', '1Q', '6M', '1Y', '2Y', '3Y', '5Y', '10Y'], { symbols: 1 }, ['VOLT']]);
      expect(ranges.ranges.VOLT).toEqual({ asOf: '2026-09-25', close: 22.99, since: '2025-11-30', low: [22.92, 22.68, 22.07, 21.15, null, null, null, null, null], high: [22.99, 22.99, 22.99, 22.99, null, null, null, null, null] });
      const candles = JSON.parse(await readFile(join(directory, 'candles.json'), 'utf8'));
      expect([candles.timeframes, candles.counts, Object.keys(candles.candles)]).toEqual([['D', 'W', 'M', 'Q', 'Y'], { symbols: 1 }, ['VOLT']]);
      // the 300 mocked daily bars end on Friday 2026-09-25 and rise 0.01 a day from 20 on 2025-11-30: D is the last three bars, W starts on Mondays, M, Q, Y on first days, the year before 2025 has no bars, ath = the highest close before August and before September
      expect(candles.candles.VOLT).toEqual({ asOf: '2026-09-25', close: 22.99, since: '2025-11-30', D: [['2026-09-23', 22.97, 22.97, 22.97], ['2026-09-24', 22.98, 22.98, 22.98], ['2026-09-25', 22.99, 22.99, 22.99]], W: [['2026-09-07', 22.81, 22.87, 22.87], ['2026-09-14', 22.88, 22.94, 22.94], ['2026-09-21', 22.95, 22.99, 22.99]], M: [['2026-07-01', 22.13, 22.43, 22.43], ['2026-08-01', 22.44, 22.74, 22.74], ['2026-09-01', 22.75, 22.99, 22.99]], Q: [['2026-01-01', 20.32, 21.21, 21.21], ['2026-04-01', 21.22, 22.12, 22.12], ['2026-07-01', 22.13, 22.99, 22.99]], Y: [null, ['2025-01-01', 20, 20.31, 20.31], ['2026-01-01', 20.32, 22.99, 22.99]], ath: [[22.43, '2026-07-31'], [22.74, '2026-08-31']] });
      const meta = await readMeta(directory, 'VOLT');
      expect(meta.holdings.pages).toEqual(['holdings/001.json']);
      expect(meta.source.holdingsDownload).toBe(csvUrlFor('VOLT'));
      const published = await treeSnapshot(directory);

      await backdate(directory);
      expect((await runUpdater(config, clients)).updatedCount).toBe(1);
      expect(await treeSnapshot(directory)).toBe(published);
      expect(await touchedFiles(directory)).toEqual([]);

      const outage = { issuer: issuerFor(['VOLT'], { down: true }), yahoo: downClient, sec: downClient };
      expect(await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), outage)).toMatchObject({ selectedCount: 1, updatedCount: 0, skippedCount: 1, failures: 0, holdings: 3, history: 29 });
      expect(await treeSnapshot(directory)).toBe(published);
    });
  });

  test('Yahoo down while the page is up keeps the whole fund (no new NAV next to stale returns)', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), healthy(['VOLT']));
      const published = await treeSnapshot(directory);
      const moved = { fetch: async (input: string | URL) => okResponse((await (await issuerFor(['VOLT']).fetch(input)).text()).replace('$35.81', '$99.99')) };
      const summary = await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), { issuer: moved, yahoo: downClient, sec: downClient });
      expect(summary).toMatchObject({ updatedCount: 0, skippedCount: 1, failures: 0 });
      expect(await treeSnapshot(directory)).toBe(published);
    });
  });

  test('a one-ticker run keeps every other row and file, even when the provider is down', async () => {
    await withFeed(async (directory) => {
      const tickers = ['AAA', 'BBB', 'CCC'];
      await runUpdater(feedConfig(directory), healthy(tickers));
      expect((await readIndex(directory)).funds.map((row: { ticker: string }) => row.ticker)).toEqual(tickers);
      const others = async () => JSON.stringify([await readMeta(directory, 'BBB'), await readMeta(directory, 'CCC')]);
      const before = await others();
      await runUpdater(feedConfig(directory, { TICKERS: 'AAA' }), healthy(tickers));
      expect((await readIndex(directory)).funds).toHaveLength(3);
      await runUpdater(feedConfig(directory, { TICKERS: 'AAA' }), { issuer: issuerFor(tickers, { down: true }), yahoo: downClient, sec: downClient });
      expect((await readIndex(directory)).funds).toHaveLength(3);
      expect(await others()).toBe(before);
    });
  });

  test('holdings that fail the guard keep the fund exactly as published and report it failed', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), healthy(['VOLT']));
      const published = await treeSnapshot(directory);
      // non-numeric percent_of_nav cells: the CSV still parses, every Weight becomes ''
      const blank = holdingsFixture.replace(/,0\.\d+,0,/g, ',n/a,0,');
      const broken = { fetch: async (input: string | URL) => String(input).startsWith('https://temaetfs.com/hubfs/') ? okResponse(blank, 'text/csv') : issuerFor(['VOLT']).fetch(input) };
      const summary = await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), { issuer: broken, yahoo: yahooFor(dailyChart('2026-09-01', 29)), sec: downClient });
      expect(summary).toMatchObject({ selectedCount: 1, updatedCount: 0, failures: 1, holdings: 3 });
      expect(allFundsFailed(summary)).toBe(true);
      expect(await treeSnapshot(directory)).toBe(published);
    });
  });
});

describe('pipeline 2', () => {
  test('a closed fund is never fetched or reported failed: its files stay as published, its index row says closed, a rerun writes nothing', async () => {
    const entry = { ticker: 'BBB', closed: '2026-10-01', source: 'https://www.sec.gov/Archives/edgar/data/1944285/notice.htm' };
    expect(() => closedFund([{ ...entry, closed: 'soon' }], 'BBB')).toThrow('CLOSED_FUNDS');
    expect(closedFund([entry], 'bbb')).toEqual(entry);
    // TEMA-1: PRVT was liquidated (last trading day 2026-09-02), so it is closed, not a fund the N-PORT gate keeps frozen
    expect(closedFund(CLOSED_FUNDS, 'PRVT')?.closed).toBe('2026-09-02');
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory), healthy(['AAA', 'BBB', 'CCC']));
      const firstRows = (await readIndex(directory)).funds;
      const bbbFiles = () => treeSnapshot(join(directory, 'funds', 'BBB'));
      const published = await bbbFiles();
      // the live catalog no longer lists BBB and its holdings would fail the guard: neither may matter
      const urls: string[] = [];
      const blank = holdingsFixture.replace(/,0\.\d+,0,/g, ',n/a,0,');
      const issuer = { fetch: async (input: string | URL) => { urls.push(String(input)); return String(input).includes('BBB-holdings') ? okResponse(blank, 'text/csv') : issuerFor(['AAA', 'CCC']).fetch(input); } };
      const yahoo = yahooFor(dailyChart('2026-09-01', 29), urls);
      const sec = { fetch: async (input: string | URL) => { urls.push(String(input)); return downClient.fetch(); } };
      CLOSED_FUNDS.push(entry);
      try {
        const summary = await runUpdater(feedConfig(directory, { TICKERS: 'BBB', EDGAR_FALLBACK: 'true' }), { issuer, yahoo, sec });
        expect(urls.filter((url) => /bbb/i.test(url))).toEqual([]);
        expect(summary).toMatchObject({ selectedCount: 0, failures: 0 });
        expect(allFundsFailed(summary)).toBe(false);
        expect(await bbbFiles()).toBe(published);
        const rows = (await readIndex(directory)).funds;
        expect(rows.map((row: { ticker: string }) => row.ticker)).toEqual(['AAA', 'BBB', 'CCC']);
        const row = rows.find((item: { ticker: string }) => item.ticker === 'BBB');
        expect(row).toMatchObject({ status: 'closed', closedDate: '2026-10-01', closedSource: entry.source, dataFile: './funds/BBB/meta.json' });
        const { status, closedDate, closedSource, ...rest } = row;
        expect(rest).toEqual(firstRows.find((item: { ticker: string }) => item.ticker === 'BBB'));
        expect(rows.filter((item: { status?: string }) => item.status === 'closed')).toHaveLength(1);
        const closed = await treeSnapshot(directory);
        await backdate(directory);
        await runUpdater(feedConfig(directory), { issuer, yahoo, sec });
        expect(await treeSnapshot(directory)).toBe(closed);
        expect(await touchedFiles(directory)).toEqual([]);
        // on the REMOVED_FUNDS list: a run with TICKERS keeps it, a full run drops its row and files, and the next one does not bring it back
        REMOVED_FUNDS.push('BBB');
        const tickers = async () => (await readIndex(directory)).funds.map((item: { ticker: string }) => item.ticker);
        await runUpdater(feedConfig(directory, { TICKERS: 'AAA' }), healthy(['AAA', 'BBB', 'CCC']));
        expect(await tickers()).toEqual(['AAA', 'BBB', 'CCC']);
        for (let i = 0; i < 2; i++) {
          await runUpdater(feedConfig(directory), healthy(['AAA', 'BBB', 'CCC']));
          expect(await tickers()).toEqual(['AAA', 'CCC']);
          expect(existsSync(join(directory, 'funds', 'BBB'))).toBe(false);
        }
      } finally {
        if (REMOVED_FUNDS.includes('BBB')) REMOVED_FUNDS.splice(REMOVED_FUNDS.indexOf('BBB'), 1);
        CLOSED_FUNDS.splice(CLOSED_FUNDS.indexOf(entry), 1);
      }
    });
  });

  test('a fund without funds/<T>/meta.json gets dataFile null and the full metrics keys; funds with meta stay listed', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory, { TICKERS: 'AAA' }), healthy(['AAA', 'BBB']));
      const funds = (await readIndex(directory)).funds;
      expect(funds.find((row: { ticker: string }) => row.ticker === 'AAA').dataFile).toBe('./funds/AAA/meta.json');
      const blank = funds.find((row: { ticker: string }) => row.ticker === 'BBB');
      expect(blank.dataFile).toBeNull();
      expect(Object.keys(blank.metrics)).toEqual(Object.keys(funds.find((row: { ticker: string }) => row.ticker === 'AAA').metrics));
      // 13 metrics plus the seven 52-week range keys (shared range-52w block) and the nine swing keys (shared swing block) and the eight dividend keys (shared dividends block) and the 32 benchmark keys (shared benchmark block), all
      // null without published history
      expect(Object.values(blank.metrics).filter((value) => value === null)).toHaveLength(69);
      expect(blank.metrics.returnsBasis).toBe(RETURNS_BASIS);
      const index = await readIndex(directory);
      index.funds = index.funds.filter((row: { ticker: string }) => row.ticker !== 'AAA');
      await writeJsonIfChanged(join(directory, 'index.json'), index);
      await runUpdater(feedConfig(directory, { TICKERS: 'BBB' }), healthy(['BBB']));
      expect((await readIndex(directory)).funds.map((row: { ticker: string }) => row.ticker)).toEqual(['AAA', 'BBB']);
    });
  });

  test('an unknown TICKERS entry is an error before any write', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory), healthy(['AAA']));
      const before = await treeSnapshot(directory);
      await expect(runUpdater(feedConfig(directory, { TICKERS: 'AAA NOPE' }), healthy(['AAA']))).rejects.toThrow('TICKERS: NOPE not in the Tema catalog or published feed; nothing was fetched or written');
      expect(await treeSnapshot(directory)).toBe(before);
    });
  });

  test('a TICKERS run neither deletes nor moves the MAX_FETCHES cursor, only a full run clears it', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory, { MAX_FETCHES: '1', CONCURRENCY: '1' }), healthy(['AAA', 'BBB']));
      const statePath = join(directory, 'update-state.json');
      expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual({ cursor: 'AAA' });
      const stateBefore = await readFile(statePath, 'utf8');
      const lines: string[] = [];
      console.log = (...values: unknown[]) => { lines.push(values.map(String).join(' ')); };
      await runUpdater(feedConfig(directory, { TICKERS: 'BBB' }), healthy(['AAA', 'BBB']));
      await runUpdater(feedConfig(directory, { TICKERS: 'BBB', MAX_FETCHES: '1' }), healthy(['AAA', 'BBB']));
      expect(await readFile(statePath, 'utf8')).toBe(stateBefore);
      expect(lines.filter((line) => line.startsWith('[ cursor    ] TICKERS run'))).toEqual(['[ cursor    ] TICKERS run: cursor untouched', '[ cursor    ] TICKERS run: cursor untouched']);
      expect(lines.some((line) => line.includes('full pass complete'))).toBe(false);
      console.log = () => undefined;
      await runUpdater(feedConfig(directory), healthy(['AAA', 'BBB']));
      expect(await readFile(statePath, 'utf8').catch(() => 'gone')).toBe('gone');
    });
  });

  test('a new fund no source answered is failed with a catalog-only row and no files; that row is never read back as published data', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory), healthy(['AAA']));
      const tickers = ['AAA', 'NEWF'];
      const row = async (ticker: string) => (await readIndex(directory)).funds.find((item: { ticker: string }) => item.ticker === ticker);
      // fund page and Yahoo down, then SKIP_YAHOO with no N-PORT-P; each twice: the second run reads the first run's catalog-only row
      const silent: Array<[Record<string, string>, Parameters<typeof runUpdater>[1]]> = [
        [{}, { issuer: issuerFor(tickers, { down: true }), yahoo: downClient, sec: downClient }],
        [{ SKIP_YAHOO: 'true', EDGAR_FALLBACK: 'true' }, { issuer: issuerFor(tickers, { down: true }), yahoo: yahooFor(dailyChart('2026-09-01', 29)), sec: downClient }],
      ];
      for (const [extra, clients] of silent) for (const _run of [1, 2]) {
        expect(await runUpdater(feedConfig(directory, { TICKERS: 'NEWF', ...extra }), clients)).toMatchObject({ selectedCount: 1, updatedCount: 0, skippedCount: 0, failures: 1 });
        expect(await row('NEWF')).toMatchObject({ dataFile: null, holdings: 0, history: 0 });
        expect(Object.keys((await row('NEWF')).metrics)).toEqual(Object.keys((await row('AAA')).metrics));
        expect(existsSync(join(directory, 'funds', 'NEWF'))).toBe(false);
      }
      // an older catalog-only row with placeholders: the first good refresh projects its row from the new meta.json only
      const index = await readIndex(directory);
      index.funds = index.funds.map((item: { ticker: string }) => item.ticker === 'NEWF' ? { ...item, asOfDate: '—', note: 'catalog only' } : item);
      await writeJsonIfChanged(join(directory, 'index.json'), index);
      expect(await runUpdater(feedConfig(directory, { TICKERS: 'NEWF' }), healthy(tickers))).toMatchObject({ updatedCount: 1, failures: 0 });
      const fresh = await row('NEWF');
      expect(fresh).toMatchObject({ dataFile: './funds/NEWF/meta.json', asOfDate: (await readMeta(directory, 'NEWF')).nav.asOfDate, holdings: 3, history: 29 });
      expect(Object.keys(fresh).sort()).toEqual(Object.keys(await row('AAA')).sort());
    });
  });
});

describe('pipeline 3', () => {
  test('the soft deadline stops taking funds but still writes the index with every row', async () => {
    expect(SOFT_DEADLINE_MS).toBe(25 * 60_000);
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory), healthy(['AAA', 'BBB']));
      const published = await treeSnapshot(directory);
      const summary = await runUpdater(feedConfig(directory), healthy(['AAA', 'BBB']), { deadlineMs: 0 });
      expect(summary).toMatchObject({ selectedCount: 2, updatedCount: 0, skippedCount: 2 });
      expect(await treeSnapshot(directory)).toBe(published);
    });
  });

  test('the deadline line is printed once after the worker pool drains, right before the two done lines', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory), healthy(['AAA', 'BBB']));
      const lines: string[] = [];
      console.log = (...values: unknown[]) => { lines.push(values.map(String).join(' ')); };
      let clock = 0;
      await runUpdater(feedConfig(directory, { CONCURRENCY: '2' }), healthy(['AAA', 'BBB']), { deadlineMs: 1500, now: () => (clock += 1000) });
      const deadline = lines.findIndex((line) => line.startsWith('[ deadline  ]'));
      expect(lines.filter((line) => line.startsWith('[ deadline  ]'))).toEqual(['[ deadline  ] soft run deadline reached; 1 funds not started keep their published state']);
      expect(lines.findLastIndex((line) => /^\[\s*\d+\/\d+\s*\]/.test(line))).toBeLessThan(deadline);
      expect(lines[deadline + 1]).toStartWith('[ done      ] ');
      expect(lines[deadline + 2]).toStartWith('[ done      ] counts:');
    });
  });

  test('allFundsFailed is true only when something was selected and every fund failed; catalog entries are retained', () => {
    const summary = { catalogCount: 3, selectedCount: 2, updatedCount: 0, skippedCount: 0, failures: 2, holdings: 0, history: 0 };
    expect([allFundsFailed(summary), allFundsFailed({ ...summary, updatedCount: 1, failures: 1 }), allFundsFailed({ ...summary, selectedCount: 0, failures: 0 })]).toEqual([true, false, false]);
    expect(retainCatalogEntries(
      [{ ticker: 'VOLT', name: 'VOLT', fundPage: 'https://temaetfs.com/volt' }],
      [{ ticker: 'VOLT', name: 'VOLT Electrification ETF', fundPage: 'https://temaetfs.com/volt' }, { ticker: 'OLDX', name: 'Former Tema ETF', fundPage: 'https://temaetfs.com/oldx' }],
    ).map((fund) => [fund.ticker, fund.name])).toEqual([['OLDX', 'Former Tema ETF'], ['VOLT', 'VOLT Electrification ETF']]);
  });

  test('N-PORT freshness: an older filing never replaces published holdings, a newer one fills a fund without data', async () => {
    expect(nportIsFresh('2026-05-31', '2026-09-30', 28)).toBe(false);
    expect(nportIsFresh('2026-09-30', '2026-09-30', 28)).toBe(false);
    expect(nportIsFresh('2026-12-31', '2026-09-30', 28)).toBe(true);
    expect(nportIsFresh('', '2026-03-31', 100)).toBe(false);
    expect(nportIsFresh('2026-05-31', null, 0)).toBe(true);
    expect(nportIsFresh('2026-05-31', null, 100)).toBe(false); // published rows without a date cannot be compared: keep them
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT', EDGAR_FALLBACK: 'true' }), healthy(['VOLT']));
      const published = await treeSnapshot(directory);
      const outage = { issuer: issuerFor(['VOLT'], { down: true }), yahoo: downClient, sec: nportClient('2026-05-31') };
      expect(await runUpdater(feedConfig(directory, { TICKERS: 'VOLT', EDGAR_FALLBACK: 'true' }), outage)).toMatchObject({ updatedCount: 0, skippedCount: 1, failures: 0 });
      expect(await treeSnapshot(directory)).toBe(published);
      const meta = await readMeta(directory, 'VOLT');
      expect([meta.holdings.asOfDate, meta.aum.value]).toEqual(['2026-09-29', 734149760]);
      // the official page is up but its CSV is gone: an older N-PORT still must not replace the published holdings
      const csvGone = { issuer: issuerFor(['VOLT'], { csvGone: true }), yahoo: yahooFor(dailyChart('2026-09-01', 29)), sec: nportClient('2026-05-31') };
      expect(await runUpdater(feedConfig(directory, { TICKERS: 'VOLT', EDGAR_FALLBACK: 'true' }), csvGone)).toMatchObject({ updatedCount: 0, skippedCount: 1 });
      expect(await treeSnapshot(directory)).toBe(published);
    });
    await withFeed(async (directory) => {
      const outage = { issuer: issuerFor(['VOLT'], { down: true }), yahoo: downClient, sec: nportClient('2026-05-31') };
      expect(await runUpdater(feedConfig(directory, { TICKERS: 'VOLT', EDGAR_FALLBACK: 'true' }), outage)).toMatchObject({ updatedCount: 1, failures: 0 });
      const meta = await readMeta(directory, 'VOLT');
      expect(meta.holdings.source).toContain('N-PORT');
      expect(meta.holdings.totalRows).toBe(1);
      expect(JSON.parse(await readFile(join(directory, 'funds', 'VOLT', 'holdings', '001.json'), 'utf8')).rows[0]).toMatchObject({ Name: 'OLD CO', Ticker: 'OLDC', Identifier: '111111111', Weight: '100', 'Shares Held': '3' });
    });
  });
  test('N-PORT freshness compares only the holdings date: a newer filing replaces N-PORT holdings although NAV and page dates are later', async () => {
    await withFeed(async (directory) => {
      // the page (as of Sep 29 2026) and Yahoo are up, the CSV link is gone: the fund is published from the 2026-05-31 N-PORT
      const csvGone = (reportDate: string) => ({ issuer: issuerFor(['VOLT'], { csvGone: true }), yahoo: yahooFor(dailyChart('2026-09-01', 29)), sec: nportClient(reportDate) });
      expect(await runUpdater(feedConfig(directory, { TICKERS: 'VOLT', EDGAR_FALLBACK: 'true' }), csvGone('2026-05-31'))).toMatchObject({ updatedCount: 1, failures: 0 });
      expect((await readMeta(directory, 'VOLT')).holdings.asOfDate).toBe('2026-05-31');
      // TEMA-1: the 2026-08-31 filing is newer than those holdings, so it must replace them (the NAV and page dates are not holdings dates)
      expect(await runUpdater(feedConfig(directory, { TICKERS: 'VOLT', EDGAR_FALLBACK: 'true' }), csvGone('2026-08-31'))).toMatchObject({ updatedCount: 1, failures: 0 });
      expect((await readMeta(directory, 'VOLT')).holdings.asOfDate).toBe('2026-08-31');
    });
  });
});

describe('pipeline 4', () => {
  test('a HISTORY_RANGE run after a full run keeps the older history and its adjusted returns and writes nothing (Q25)', async () => {
    await withFeed(async (directory) => {
      // Yahoo-style adjusted closes: a distribution before the window lowers every earlier adjusted close
      const full = adjustedChart('2023-01-01', 1370, [[200, 0.5], [900, 0.4], [1300, 0.3]]);
      const run = (chart: unknown, env: Record<string, string>) => runUpdater(feedConfig(directory, { TICKERS: 'VOLT', ...env }), { issuer: issuerFor(['VOLT'], { inception: '01/01/23' }), yahoo: yahooFor(chart), sec: downClient });
      await run(full, {});
      const published = await treeSnapshot(directory);
      expect((await readIndex(directory)).funds[0].metrics.cagr3y).not.toBeNull();
      expect(await run(windowOf(full, 365), { HISTORY_RANGE: '1y' })).toMatchObject({ updatedCount: 1, failures: 0 });
      expect(await treeSnapshot(directory)).toBe(published);
      expect((await readMeta(directory, 'VOLT')).history.totalRows).toBe(1370);
      // a truncated `max` answer (Yahoo served 2 bars for some funds on 2026-10-29) never shrinks the history either:
      // one that joins the published days keeps them all, one that does not join keeps the fund as published
      await run(windowOf(full, 2), {});
      expect(await treeSnapshot(directory)).toBe(published);
      await run(dailyChart('2030-01-01', 1), {});
      expect(await treeSnapshot(directory)).toBe(published);
      expect((await readMeta(directory, 'VOLT')).history.totalRows).toBe(1370);
    });
  });

  test('a TER the source stops publishing becomes null, SKIP_YAHOO carries returns and history untouched', async () => {
    await withFeed(async (directory) => {
      const chart = dailyChart('2023-01-01', 1370);
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), healthy(['VOLT'], chart));
      expect((await readIndex(directory)).funds[0].terValue).toBe(0.75);
      const before = await readMeta(directory, 'VOLT');
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT', SKIP_YAHOO: 'true' }), { issuer: issuerFor(['VOLT']), yahoo: downClient, sec: downClient });
      const after = await readMeta(directory, 'VOLT');
      expect([after.returns, after.history]).toEqual([before.returns, before.history]);
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), { issuer: issuerFor(['VOLT'], { ter: null }), yahoo: yahooFor(chart), sec: downClient });
      const row = (await readIndex(directory)).funds[0];
      expect([row.terValue, row.ter]).toEqual([null, '—']);
    });
  });

  test('stale history pages are removed after the new meta.json lists the new ones', async () => {
    await withFeed(async (directory) => {
      const run = (chart: unknown, pageSize = '10') => runUpdater(feedConfig(directory, { TICKERS: 'AAA', HISTORY_PAGE_SIZE: pageSize }), { issuer: issuerFor(['AAA']), yahoo: yahooFor(chart), sec: downClient });
      await run(dailyChart('2026-08-01', 29));
      expect((await readdir(join(directory, 'funds', 'AAA', 'history'))).sort()).toEqual(['001.json', '002.json', '003.json']);
      // the same 29 days in larger pages: a fresh chart no longer replaces the published history, the page size does the shrinking
      await run(dailyChart('2026-08-01', 29), '15');
      expect((await readdir(join(directory, 'funds', 'AAA', 'history'))).sort()).toEqual(['001.json', '002.json']);
      expect((await readMeta(directory, 'AAA')).history.pages).toEqual(['history/001.json', 'history/002.json']);
    });
  });

  test('JSON writes ignore run timestamps, keep the previous stamp on stable reruns and leave no temp files', async () => {
    expect(samePublishedContent({ generatedAt: 'one', source: { url: '/funds', catalogReadAt: 'old' }, items: [{ z: 1, generatedAt: 'nested' }] },
      { items: [{ generatedAt: 'new', z: 1 }], source: { catalogReadAt: 'fresh', url: '/funds' }, generatedAt: 'two' })).toBe(true);
    const directory = await mkdtemp(join(tmpdir(), 'tema-write-'));
    try {
      const path = join(directory, 'index.json');
      expect(await writeJsonIfChanged(path, { generatedAt: 'first', source: { url: '/funds' } })).toBe(true);
      const original = await readFile(path, 'utf8');
      expect(await writeJsonIfChanged(path, { generatedAt: 'second', source: { url: '/funds' } })).toBe(false);
      expect(await readFile(path, 'utf8')).toBe(original);
      expect(await writeJsonIfChanged(path, { generatedAt: 'third', source: { url: '/changed' } })).toBe(true);
      expect((await readdir(directory)).sort()).toEqual(['index.json']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('a chart that does not join is asked once more from the last published day minus 10 days: not joined twice keeps the history and updates the fund', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), healthy(['VOLT'])); // Sep 1..29, closes 20 + 0.01 a day
      const history = async () => Object.fromEntries(await Promise.all((await readdir(join(directory, 'funds', 'VOLT', 'history'))).sort().map(async (name) => [name, await readFile(join(directory, 'funds', 'VOLT', 'history', name), 'utf8')])));
      const published = await history();
      const before = await readMeta(directory, 'VOLT');
      const lone = epoch('2026-10-12'); // 13 days after the last published day
      let retry: unknown = null;
      const chartUrls: string[] = [];
      const yahoo = { fetch: async (input: string | URL) => {
        const url = String(input);
        if (url.includes('includePrePost=false')) return okResponse(JSON.stringify(SWING_CHART), 'application/json');
        chartUrls.push(url);
        return okResponse(JSON.stringify(url.includes('period1=0&') ? dailyChart('2026-10-12', 1) : retry ?? dailyChart('2026-10-12', 1)), 'application/json');
      } };
      const base = issuerFor(['VOLT']);
      const issuer = { fetch: async (input: string | URL) => {
        const response = await base.fetch(input);
        return String(input) === 'https://temaetfs.com/volt' ? okResponse((await response.text()).replace('0.75%', '0.65%')) : response;
      } };
      const warned: string[] = [];
      const realWarn = console.warn;
      console.warn = (...args: unknown[]) => { warned.push(args.join(' ')); };
      try {
        // no overlap twice (Yahoo serves one bar of Oct 12): the history stays byte for byte, the new TER is published, not failed
        expect(await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), { issuer, yahoo, sec: downClient })).toMatchObject({ updatedCount: 1, failures: 0 });
        expect(await history()).toEqual(published);
        const after = await readMeta(directory, 'VOLT');
        expect(JSON.stringify(after)).not.toBe(JSON.stringify(before));
        expect((await readIndex(directory)).funds[0].terValue).toBe(0.65);
        expect([after.history, after.returns, after.distributions]).toEqual([before.history, before.returns, before.distributions]);
        expect(chartUrls.some((url) => url.includes(`period1=${epoch('2026-09-19')}&`))).toBe(true); // Sep 29 minus 10 days
        expect(warned.filter((line) => line.startsWith('[ chart     ] VOLT:'))).toHaveLength(1);
        expect(warned[warned.length - 1]).toContain('kept the published history');
        expect(process.exitCode ?? 0).toBe(0);

        // the request from Sep 19 overlaps the published days: joined, the history grows
        const joined = dailyChart('2026-09-28', 15); // Sep 28..Oct 12: the closes go on from 20.27
        const result = joined.chart.result[0];
        result.indicators.quote[0].close = result.indicators.quote[0].close.map((close) => Math.round((close + 0.27) * 100) / 100);
        result.indicators.adjclose[0].adjclose = result.indicators.quote[0].close;
        retry = joined;
        expect(lone).toBe(result.timestamp[result.timestamp.length - 1]);
        await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), { issuer, yahoo, sec: downClient });
        expect((await readMeta(directory, 'VOLT')).history.totalRows).toBe(29 + 13);
        expect(warned[warned.length - 1]).toContain('joined it');
        expect(process.exitCode ?? 0).toBe(0);
      } finally {
        console.warn = realWarn;
      }
    });
  });
});

describe('pipeline 5', () => {
  test('a relaxed guard still keeps numeric published weights from an all-blank sheet (Q24)', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), healthy(['VOLT']));
      const published = await treeSnapshot(directory);
      const blank = holdingsFixture.replace(/,0\.\d+,0,/g, ',n/a,0,');
      const broken = { fetch: async (input: string | URL) => String(input).startsWith('https://temaetfs.com/hubfs/') ? okResponse(blank, 'text/csv') : issuerFor(['VOLT']).fetch(input) };
      HOLDINGS_GUARD_RELAX.VOLT = ['numeric', 'sum'];
      try {
        expect(await runUpdater(feedConfig(directory, { TICKERS: 'VOLT' }), { issuer: broken, yahoo: yahooFor(dailyChart('2026-09-01', 29)), sec: downClient })).toMatchObject({ updatedCount: 0, failures: 1 });
      } finally {
        delete HOLDINGS_GUARD_RELAX.VOLT;
      }
      expect(await treeSnapshot(directory)).toBe(published);
      expect(holdingsWeightCount(['Name', 'Weight'], [['A', '-'], ['B', '2']])).toBe(1);
    });
  });

  test('TICKERS outside the live catalog stops the run before any fund request; a stale catalog-only row is dropped (Q27)', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory), healthy(['AAA']));
      const index = await readIndex(directory);
      index.funds.push(minimalIndexFund({ ticker: 'NOPE', name: 'NOPE', fundPage: 'https://temaetfs.com/nope' }));
      await writeJsonIfChanged(join(directory, 'index.json'), index);
      const before = await treeSnapshot(directory);
      const urls: string[] = [];
      const issuer = { fetch: async (input: string | URL) => { urls.push(String(input)); return issuerFor(['AAA']).fetch(input); } };
      await expect(runUpdater(feedConfig(directory, { TICKERS: 'NOPE' }), { issuer, yahoo: yahooFor(dailyChart('2026-09-01', 29), urls), sec: downClient })).rejects.toThrow('TICKERS: NOPE not in the Tema catalog or published feed');
      expect(urls).toEqual(['https://temaetfs.com/funds']);
      expect(await treeSnapshot(directory)).toBe(before);
      await runUpdater(feedConfig(directory), healthy(['AAA']));
      expect((await readIndex(directory)).funds.map((row: { ticker: string }) => row.ticker)).toEqual(['AAA']);
    });
  });

  test('NEW FUNDS announces a fund on its first successful publish, a failed new fund as not published yet (Q28)', async () => {
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory), healthy(['AAA']));
      const tickers = ['AAA', 'BBB', 'CCC'];
      const base = healthy(tickers);
      const cccDown = {
        issuer: { fetch: async (input: string | URL) => (/\/ccc$/.test(String(input)) ? new Response('down', { status: 503 }) : base.issuer.fetch(input)) },
        yahoo: { fetch: async (input: string | URL) => (String(input).includes('/chart/CCC') ? new Response('down', { status: 503 }) : base.yahoo.fetch(input)) },
        sec: downClient,
      };
      process.env.GITHUB_STEP_SUMMARY = join(directory, 'summary.md');
      const lines: string[] = [];
      console.log = (line: unknown) => { if (/^NEW FUNDS/.test(String(line))) lines.push(String(line)); };
      await runUpdater(feedConfig(directory), cccDown);
      expect(lines).toEqual(['NEW FUNDS: BBB', 'NEW FUNDS (not published yet): CCC']);
      expect(readFileSync(join(directory, 'summary.md'), 'utf8')).toBe('### NEW FUNDS\n\nNEW FUNDS: BBB\nNEW FUNDS (not published yet): CCC\n');
      lines.length = 0;
      await runUpdater(feedConfig(directory), cccDown);
      expect(lines).toEqual([]);
      await runUpdater(feedConfig(directory), base);
      expect(lines).toEqual(['NEW FUNDS: CCC']);
    });
  });
});

// ===========================================================================
describe('pipeline 6', () => {
  test('a fund listed off the valid exchanges leaves the feed with every file in a run without TICKERS, a TICKERS run keeps it, it does not come back', async () => {
    expect(['NYSE Arca', 'NASDAQ - XNAS', 'Cboe BZX', 'NGM', 'PCX', 'BTS'].map(onValidExchange)).toEqual([true, true, true, true, true, true]);
    expect(['TXSE', 'TEX', 'OTC Markets OTCQB', 'NYSE Texas', 'LSE', '', '—', null].map(onValidExchange)).toEqual([false, false, false, false, false, null, null, null]);
    const many = Array.from({ length: 5 }, (_, i) => ({ ticker: `F${i}`, exchange: 'TXSE' }));
    expect(takeOffExchange(many.slice(), many, { full: true })).toEqual([]); // most of the feed at once: a broken source
    const blank = [{ ticker: 'AAA', exchange: '' }, { ticker: 'NEW', exchange: '' }];
    expect([takeOffExchange(blank, [], { full: false, known: ['NEW'] }), blank.map((row) => row.ticker)]).toEqual([['NEW'], ['AAA']]);
    await withFeed(async (directory) => {
      await runUpdater(feedConfig(directory), healthy(['AAA', 'BBB', 'CCC']));
      const rows = async () => (await readIndex(directory)).funds;
      const tickers = async () => (await rows()).map((row: { ticker: string }) => row.ticker);
      await writeJsonIfChanged(join(directory, 'tradingview.json'), { version: 1, tickers: { AAA: '2026-01-01T00:00:00.000Z', BBB: '2026-01-01T00:00:00.000Z' } });
      const index = await readIndex(directory);
      index.funds[1].exchange = 'TXSE';
      await writeJsonIfChanged(join(directory, 'index.json'), index);
      await runUpdater(feedConfig(directory, { TICKERS: 'AAA' }), healthy(['AAA', 'BBB', 'CCC']));
      expect(await tickers()).toEqual(['AAA', 'BBB', 'CCC']);
      await runUpdater(feedConfig(directory, { MAX_FETCHES: '1' }), healthy(['AAA', 'BBB', 'CCC'])); // reads AAA only
      expect(await tickers()).toEqual(['AAA', 'CCC']);
      expect(await treeSnapshot(directory)).not.toContain('BBB');
    });
  }, 30_000);
});

describe('network', () => {
  const client = (fetchImpl: FetchFunction, extra: Record<string, unknown> = {}) =>
    createPacedHttpClient({ gate: { pace: async () => undefined }, retries: 1, userAgent: 'test', sleep: async () => undefined, fetchImpl, ...extra });

  test('429 is retried honouring Retry-After, the user agent is kept, each attempt is paced, bounded backoff for network errors', async () => {
    const responses = [new Response('busy', { status: 429, headers: { 'retry-after': '2' } }), new Response('ready', { status: 200 })];
    const waits: number[] = [];
    const userAgents: Array<string | null> = [];
    let paced = 0;
    const retrying = createPacedHttpClient({
      gate: { pace: async () => { paced += 1; } }, retries: 1, userAgent: 'Tema test runner test@invalid.test',
      fetchImpl: async (_input, init) => { userAgents.push(new Headers(init?.headers).get('user-agent')); return responses.shift()!; },
      sleep: async (milliseconds) => { waits.push(milliseconds); }, now: () => 0,
    });
    expect((await retrying.fetch('https://example.test/data')).status).toBe(200);
    expect([paced, waits, userAgents]).toEqual([2, [2000], ['Tema test runner test@invalid.test', 'Tema test runner test@invalid.test']]);

    let requests = 0;
    const flaky = createPacedHttpClient({
      gate: { pace: async () => undefined }, retries: 1, userAgent: 'test',
      fetchImpl: async () => { requests += 1; if (requests === 1) throw new Error('temporary network failure'); return new Response('ok', { status: 200 }); },
      sleep: async (milliseconds) => { waits.push(milliseconds); },
    });
    expect((await flaky.fetch('https://example.test/data')).status).toBe(200);
    expect([requests, waits.at(-1)]).toEqual([2, 500]);
    expect([isRetryableHttpStatus(429), isRetryableHttpStatus(503), isRetryableHttpStatus(403)]).toEqual([true, true, false]);
    expect(retryDelayMilliseconds('Wed, 21 Oct 2015 07:28:02 GMT', 0, Date.parse('Wed, 21 Oct 2015 07:28:00 GMT'))).toBe(2000);
  });

  test('retries are bounded and a failure never echoes the query string', async () => {
    let attempts = 0;
    const denied = client((async () => { attempts += 1; return new Response('denied', { status: 403 }); }) as unknown as typeof fetch, { retries: 0 });
    await expect(responseText(denied, 'https://example.test/private?token=must-not-leak')).rejects.toThrow('HTTP 403 for example.test/private');
    expect(attempts).toBe(1);
    attempts = 0;
    const busy = client((async () => { attempts += 1; return new Response('busy', { status: 503 }); }) as unknown as typeof fetch, { retries: 2 });
    await expect(responseText(busy, 'https://example.test/x')).rejects.toThrow();
    expect(attempts).toBe(3);
  });

  test('the timeout covers the headers and the body: a stalled request or body is retried, then fails', async () => {
    let attempts = 0;
    const silent = client((() => { attempts += 1; return new Promise<Response>(() => undefined); }) as unknown as typeof fetch, { timeoutMs: 20 });
    await expect(responseText(silent, 'https://example.test/slow?token=secret')).rejects.toThrow(/timed out after 0s for example\.test\/slow$/);
    expect(attempts).toBe(2);
    attempts = 0;
    const stalled = client((async () => {
      attempts += 1;
      if (attempts === 1) return new Response(new ReadableStream({ start() { /* never enqueues, never closes */ } }), { status: 200 });
      return new Response('complete body', { status: 200 });
    }) as unknown as typeof fetch, { timeoutMs: 30 });
    expect(await responseText(stalled, 'https://example.test/stall')).toBe('complete body');
    expect(attempts).toBe(2);
  });
});

describe('network 2', () => {
  test('in-flight peak is 1 at CONCURRENCY=1 and N at CONCURRENCY=N (offline counter)', async () => {
    const tickers = ['AAA', 'BBB', 'CCC'];
    const run = async (concurrency: number): Promise<number> => {
      let inFlight = 0, peak = 0;
      const base = issuerFor(tickers);
      const chart = JSON.stringify(dailyChart('2026-09-01', 29));
      const counting = (async (input: string | URL) => {
        inFlight += 1; peak = Math.max(peak, inFlight);
        try {
          await new Promise((resolveWait) => setTimeout(resolveWait, 25));
          return String(input).includes('finance/chart') ? okResponse(chart, 'application/json') : await base.fetch(input);
        } finally { inFlight -= 1; }
      }) as unknown as typeof fetch;
      await withFeed(async (directory) => {
        const config = feedConfig(directory, { CONCURRENCY: String(concurrency) });
        expect(await runUpdater(config, createProviderHttpClients(config, counting))).toMatchObject({ updatedCount: 3, failures: 0 });
      });
      return peak;
    };
    expect(await run(1)).toBe(1);
    expect(await run(3)).toBe(3);
  });

  test('request lanes pace independently: callers of different lanes start together, a lane waits one sleep', async () => {
    let clock = 0;
    const waits: number[] = [];
    const gate = createRequestGate(2, 10, () => clock, async (milliseconds) => { waits.push(milliseconds); clock += milliseconds; });
    await Promise.all([gate.pace(), gate.pace(), gate.pace(), gate.pace()]);
    expect(waits).toEqual([10]);
    let rejectSleep = true;
    const recovery = createRequestGate(1, 5, () => 0, async () => { if (rejectSleep) { rejectSleep = false; throw new Error('simulated lane delay failure'); } });
    await recovery.pace();
    await expect(recovery.pace()).rejects.toThrow('simulated lane delay failure');
    await recovery.pace();
  });

  test('HISTORY_RANGE reaches the Yahoo request as explicit period1/period2', async () => {
    const max = new URL(yahooChartUrl('VOLT', 'max', 20_000));
    expect([max.pathname, max.searchParams.get('period1'), max.searchParams.get('period2'), max.searchParams.get('interval'), max.searchParams.has('range')]).toEqual(['/v8/finance/chart/VOLT', '0', '20000', '1d', false]);
    expect(new URL(yahooChartUrl('VOLT', '10y', 20_000)).searchParams.get('period1')).toBe(String(Math.floor(20_000 - 10 * 365.25 * 86_400)));
    await withFeed(async (directory) => {
      const urls: string[] = [];
      await runUpdater(feedConfig(directory, { TICKERS: 'VOLT', HISTORY_RANGE: '5y' }), { issuer: issuerFor(['VOLT']), yahoo: yahooFor(dailyChart('2026-09-01', 29), urls), sec: downClient });
      // the brand's own chart request, not the swing block's period1=0 one
      const own = urls.find((url) => url.includes('/chart/VOLT') && !url.includes('includePrePost=false')) ?? '';
      const [period1, period2] = ['period1', 'period2'].map((name) => Number(new URL(own).searchParams.get(name)));
      expect(period1).toBeGreaterThan(0);
      expect(Math.round((period2 - period1) / 86_400 / 365.25)).toBe(5);
    });
  });
});
