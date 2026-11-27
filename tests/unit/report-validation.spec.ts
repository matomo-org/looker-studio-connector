/**
 * Matomo - free/libre analytics platform
 * @link https://matomo.org
 * @license http://www.gnu.org/licenses/gpl-3.0.html GPL v3 or later
 */

import { createHash } from 'node:crypto';
import * as Api from '../../src/api';
import { getReportMetadata } from '../../src/config';
import { getData, getSchema, getValidatedReportParams } from '../../src/data';

jest.mock('../../src/api', () => ({ fetch: jest.fn(), fetchAll: jest.fn() }));
jest.mock('../../src/env', () => ({
  __esModule: true,
  default: { CONFIG_REQUEST_CACHE_TTL_SECS: '60', MAX_ROWS_TO_FETCH_PER_REQUEST: '1000' },
}));
jest.mock('../../src/log', () => ({ debugLog: jest.fn(), log: jest.fn(), logError: jest.fn() }));
jest.mock('dayjs/esm', () => ({ __esModule: true, default: require('dayjs') }));
jest.mock('dayjs/esm/plugin/weekOfYear', () => ({
  __esModule: true, default: require('dayjs/plugin/weekOfYear'),
}));
jest.mock('../../src/connector', () => ({
  __esModule: true,
  default: {
    FieldType: { TEXT: 'TEXT', NUMBER: 'NUMBER' },
    newUserError() {
      let message: string;
      return {
        setText(text: string) { message = text; return this; },
        throwException() { throw new Error(message); },
      };
    },
    getFields() {
      const fields = [];
      const builder = (dimension: boolean) => {
        const field = {
          id: '', type: '',
          setId(id: string) { this.id = id; return this; },
          setName() { return this; },
          setType(type: string) { this.type = type; return this; },
          setIsReaggregatable() { return this; },
          getId() { return this.id; },
          getType() { return this.type; },
          isDimension() { return dimension; },
        };
        fields.push(field);
        return field;
      };
      return {
        newMetric: () => builder(false),
        newDimension: () => builder(true),
        getFieldById: (id: string) => fields.find((field) => field.id === id),
        asArray: () => fields,
        build: () => fields.map((field) => ({ name: field.id })),
      };
    },
  },
}));

const fetch = Api.fetch as jest.Mock;
const fetchAll = Api.fetchAll as jest.Mock;
const stored = new Map<string, string>();
const expires = new Map<string, number>();
const properties = new Map<string, string>();
let locale: string;
const cache = {
  get: jest.fn((key: string) => Date.now() < (expires.get(key) || 0) ? stored.get(key) || null : null),
  put: jest.fn((key: string, value: string, ttl: number) => { stored.set(key, value); }),
};

function report(module = 'Goals', action = 'get', parameters?: Record<string, unknown>) {
  return { module, action, parameters, metrics: { nb_visits: 'Visits' }, category: 'Goals', name: 'Report' };
}
function selection(parameters = {}, module = 'Goals', action = 'get') {
  return JSON.stringify({ apiModule: module, apiAction: action, ...parameters });
}
function request(selected = selection()) {
  return {
    configParams: { idsite: '1', report: selected },
    dateRange: { startDate: '2023-02-15', endDate: '2023-02-15' },
    fields: [{ name: 'nb_visits' }],
  } as any;
}

beforeEach(() => {
  stored.clear();
  expires.clear();
  properties.clear();
  properties.set('dscc.username', 'https://first.example/');
  properties.set('dscc.token', 'first-token');
  locale = 'en';
  Object.assign(globalThis, {
    CacheService: { getUserCache: () => cache },
    PropertiesService: { getUserProperties: () => ({ getProperty: (key: string) => properties.get(key) }) },
    Session: { getActiveUserLocale: () => locale },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (algorithm: string, value: string) => Array.from(createHash(algorithm).update(value).digest())
        .map((byte) => byte > 127 ? byte - 256 : byte),
    },
  });
  cache.put.mockImplementation((key, value, ttl) => {
    stored.set(key, value);
    expires.set(key, Date.now() + ttl * 1000);
  });
  fetch.mockReset();
  fetchAll.mockReset();
  fetch.mockReturnValue([report()]);
});

describe('metadata cache isolation', () => {
  it('reuses metadata for the same identity and site with the five-minute TTL', () => {
    const first = getReportMetadata('1');
    expect(getReportMetadata('1')).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cache.put).toHaveBeenCalledWith(expect.any(String), expect.any(String), 300);
    const key = cache.put.mock.calls[0][0];
    expect(key).not.toContain('first.example');
    expect(key).not.toContain('first-token');
    expect(key.length).toBeLessThanOrEqual(250);
  });

  it.each(['instance', 'token', 'locale', 'site'])('does not reuse metadata after changing %s', (change) => {
    getReportMetadata('1');
    if (change === 'instance') properties.set('dscc.username', 'https://second.example/');
    if (change === 'token') properties.set('dscc.token', 'restricted-token');
    if (change === 'locale') locale = 'fr';
    fetch.mockReturnValue([report('Actions', 'getPageUrls')]);
    const next = getReportMetadata(change === 'site' ? '2' : '1');
    expect(next.reportMetadata[0].module).toBe('Actions');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(cache.put.mock.calls[0][0]).not.toBe(cache.put.mock.calls[1][0]);
  });

  it('refreshes the cached report list when explicitly requested', () => {
    getReportMetadata('1');
    fetch.mockReturnValue([report('Actions', 'getPageUrls')]);
    expect(getReportMetadata('1', true).reportMetadata[0].module).toBe('Actions');
    expect(getReportMetadata('1').reportMetadata[0].module).toBe('Actions');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('report variant validation', () => {
  it('reuses metadata for validation until it expires, then observes report changes', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000000);
    try {
      expect(getValidatedReportParams('1', selection())).toEqual({ apiModule: 'Goals', apiAction: 'get' });
      fetch.mockReturnValue([report('Actions', 'getPageUrls')]);
      clock.mockReturnValue(1299999);
      expect(getValidatedReportParams('1', selection())).toEqual({ apiModule: 'Goals', apiAction: 'get' });
      expect(fetch).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(1300000);
      expect(() => getValidatedReportParams('1', selection())).toThrow('not available for this site');
      expect(getValidatedReportParams('1', selection({}, 'Actions', 'getPageUrls')))
        .toEqual({ apiModule: 'Actions', apiAction: 'getPageUrls' });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['Goals', 'get', 'idGoal', 4],
    ['Goals', 'getVisitsUntilConversion', 'idGoal', 'ecommerceOrder'],
    ['Goals', 'getDaysToConversion', 'idGoal', 4],
    ['FormAnalytics', 'get', 'idForm', 2],
    ['Funnels', 'getMetrics', 'idFunnel', 3],
    ['Funnels', 'getFunnelFlow', 'idGoal', 4],
  ])('accepts the advertised %s.%s variant and stringified IDs', (module, action, key, value) => {
    fetch.mockReturnValue([report(module, action), report(module, action, { [key]: value })]);
    expect(getValidatedReportParams('1', selection({ [key]: String(value) }, module, action)))
      .toEqual({ apiModule: module, apiAction: action, [key]: String(value) });
    expect(getValidatedReportParams('1', selection({}, module, action)))
      .toEqual({ apiModule: module, apiAction: action });
  });

  it('matches both funnel parameter sets regardless of metadata order', () => {
    fetch.mockReturnValue([
      report('Funnels', 'getMetrics', { idGoal: '4' }),
      report('Funnels', 'getMetrics', { idFunnel: '3' }),
    ]);
    for (const parameters of [{ idGoal: '4' }, { idFunnel: '3' }]) {
      expect(getValidatedReportParams('1', selection(parameters, 'Funnels', 'getMetrics')))
        .toEqual({ apiModule: 'Funnels', apiAction: 'getMetrics', ...parameters });
    }
    expect(() => getValidatedReportParams('1', selection({ idGoal: '4', idFunnel: '3' }, 'Funnels', 'getMetrics')))
      .toThrow('unsupported parameters');
  });

  it.each(['anything', 999, null, {}, [], true])('rejects an unadvertised parameter value %p', (idGoal) => {
    fetch.mockReturnValue([report(), report('Goals', 'get', { idGoal: '4' })]);
    expect(() => getValidatedReportParams('1', selection({ idGoal }))).toThrow('unsupported parameters');
  });

  it('rejects missing parameters when no parameterless variant is advertised', () => {
    fetch.mockReturnValue([report('Goals', 'get', { idGoal: '4' })]);
    expect(() => getValidatedReportParams('1', selection())).toThrow('unsupported parameters');
  });

  it.each(['method', 'module', 'format', 'token_auth', 'idSite', 'period', 'date', 'segment', 'filter_limit', '__proto__'])
  ('blocks injected %s before schema or report-data API requests', (key) => {
    // Preserve __proto__ as an own JSON key, including under TypeScript's ES5 transform.
    const malicious = `{"apiModule":"Goals","apiAction":"get",${JSON.stringify(key)}:"injected"}`;
    expect(() => getSchema(request(malicious))).toThrow('unsupported parameters');
    expect(() => getData(request(malicious))).toThrow('unsupported parameters');
    expect(fetchAll).not.toHaveBeenCalled();
    expect(fetch.mock.calls.every(([method]) => method === 'API.getReportMetadata')).toBe(true);
  });

  it.each(['{', 'null', '[]', '"text"', '{"apiModule":1,"apiAction":"get"}'])
  ('rejects malformed selections %s before any API request', (selected) => {
    expect(() => getSchema(request(selected))).toThrow('selected Matomo report is invalid');
    expect(fetch).not.toHaveBeenCalled();
    expect(fetchAll).not.toHaveBeenCalled();
  });

  it('rejects a non-report method before any schema or data request', () => {
    expect(() => getData(request(selection({}, 'UsersManager', 'setUserAccess')))).toThrow('not available for this site');
    expect(fetchAll).not.toHaveBeenCalled();
    expect(fetch.mock.calls.map(([method]) => method)).toEqual(['API.getReportMetadata']);
  });
});

describe('uncacheable metadata', () => {
  it.each(['oversize', 'evicted'])('validates getData once when metadata is %s', (reason) => {
    const metadata = report();
    if (reason === 'oversize') metadata.name = 'x'.repeat(110000);
    cache.put.mockImplementation(() => { if (reason === 'oversize') throw new Error('Cache value too large'); });
    fetch.mockImplementation((method) => method === 'API.getReportMetadata' ? [metadata] : [{ nb_visits: 7 }]);
    fetchAll.mockReturnValue([metadata, {}, { currency: 'USD' }]);
    const result = getData(request());
    expect(result.rows).toEqual([{ values: ['7'] }]);
    expect(fetch.mock.calls.map(([method]) => method)).toEqual(['API.getReportMetadata', 'Goals.get']);
    expect(fetchAll).toHaveBeenCalledTimes(1);
    expect(fetchAll.mock.calls[0][0][0].method).toBe('API.getMetadata');
    if (reason === 'oversize') expect(Buffer.byteLength(cache.put.mock.calls[0][1])).toBeGreaterThan(100 * 1024);
  });
});
