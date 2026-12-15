/**
 * Matomo - free/libre analytics platform
 *
 * @link https://matomo.org
 * @license http://www.gnu.org/licenses/gpl-3.0.html GPL v3 or later
 */

import { ConnectorParams } from './connector';
import * as Api from './api';
import { DataTableRow } from './api';
import env from './env';
import { debugLog } from './log';
import { DATE_DIMENSIONS, getReportData } from './data';

type ConnectorRequest = GoogleAppsScript.Data_Studio.Request<ConnectorParams>;
type LookerFilter = GoogleAppsScript.Data_Studio.DimensionsFilters;
type LookerFilters = ConnectorRequest['dimensionsFilters'];
type ValueMatcher = (value: string | null, values: string[], regExp?: RegExp) => boolean;
type RowMatcher = (row: DataTableRow) => boolean;
export type TotalModeResult = { reportData: DataTableRow[], filtersApplied: boolean };

const MAX_FILTER_PATTERN_LENGTH = 25000;

const FLAT_TOTALS_UNSUPPORTED_METHODS = [
  'Referrers.getKeywords',
];

const TOTALS_UNSUPPORTED_METHODS = [
  'Funnels.getFunnelFlow',
  'Funnels.getFunnelFlowTable',
  'UsersFlow.getUsersFlow',
  'UsersFlow.getUsersFlowPretty',
];

const TOTALS_SOURCE_ACTIONS: Record<string, string> = {
  'Referrers.getAll': 'getReferrerType',
};

const STORED_LABEL_COLUMNS: Record<string, string> = {
  'DevicePlugins.getPlugin': 'DevicePlugins_Plugin',
  'Goals.getDaysToConversion': 'Goals_DaysToConversion',
  'Goals.getVisitsUntilConversion': 'Goals_VisitsUntilConversion',
  'MediaAnalytics.getAudioHours': 'MediaAnalytics_Hour',
  'MediaAnalytics.getAudioResources': 'MediaAnalytics_MediaResource',
  'MediaAnalytics.getAudioTitles': 'MediaAnalytics_MediaTitle',
  'MediaAnalytics.getGroupedAudioResources': 'MediaAnalytics_GroupedResource',
  'MediaAnalytics.getGroupedVideoResources': 'MediaAnalytics_GroupedResource',
  'MediaAnalytics.getPlayers': 'MediaAnalytics_PlayerName',
  'MediaAnalytics.getVideoHours': 'MediaAnalytics_Hour',
  'MediaAnalytics.getVideoResolutions': 'MediaAnalytics_Resolution',
  'MediaAnalytics.getVideoResources': 'MediaAnalytics_MediaResource',
  'MediaAnalytics.getVideoTitles': 'MediaAnalytics_MediaTitle',
  'VisitTime.getVisitInformationPerLocalTime': 'VisitTime_LocalTime',
  'VisitTime.getVisitInformationPerServerTime': 'CoreHome_VisitFirstActionTime',
  'VisitorInterest.getNumberOfVisitsByDaysSinceLast': 'VisitorInterest_VisitorDaysSinceLast',
  'VisitorInterest.getNumberOfVisitsByVisitCount': 'VisitorInterest_VisitsbyVisitNumber',
  'VisitorInterest.getNumberOfVisitsPerPage': 'VisitorInterest_PagesPerVisit',
  'VisitorInterest.getNumberOfVisitsPerVisitDuration': 'VisitorInterest_VisitDuration',
};

const PATTERN_TOTALS_UNSUPPORTED_METHODS = [
  'Contents.getContentNames',
];

const NON_ADDITIVE_METRIC_PATTERN = /(uniq_visitors|nb_users)$/;

const PREFERRED_CHECK_COLUMNS = ['nb_visits', 'nb_hits', 'nb_events', 'nb_conversions'];

const MAX_CHECK_COLUMNS = 3;

const FLAT_TOTAL_PARAMS = { flat: '1', expanded: '1' };

const EXTREME_COLUMN_PATTERN = /^(max|min)_/;

const SUMMARY_ROW_LABEL_PATTERN = '-1\\z';

const toNumber = (value: string | null) => (value === null ? NaN : parseFloat(value));

const FILTER_MATCHERS: Record<string, ValueMatcher> = {
  EQUALS: (value, values) => value !== null && value === values[0],
  CONTAINS: (value, values) => value !== null && value.indexOf(values[0]) !== -1,
  REGEXP_PARTIAL_MATCH: (value, values, regExp) => value !== null && regExp.test(value),
  REGEXP_EXACT_MATCH: (value, values, regExp) => value !== null && regExp.test(value),
  IN_LIST: (value, values) => value !== null && values.indexOf(value) !== -1,
  IS_NULL: (value) => value === null || value === '',
  BETWEEN: (value, values) => toNumber(value) >= parseFloat(values[0]) && toNumber(value) <= parseFloat(values[1]),
  NUMERIC_GREATER_THAN: (value, values) => toNumber(value) > parseFloat(values[0]),
  NUMERIC_GREATER_THAN_OR_EQUAL: (value, values) => toNumber(value) >= parseFloat(values[0]),
  NUMERIC_LESS_THAN: (value, values) => toNumber(value) < parseFloat(values[0]),
  NUMERIC_LESS_THAN_OR_EQUAL: (value, values) => toNumber(value) <= parseFloat(values[0]),
};

const HTML_ENTITY_VARIANTS: Record<string, string[]> = {
  '&': ['\\x26amp;'],
  '<': ['\\x26lt;'],
  '>': ['\\x26gt;'],
  '"': ['\\x26quot;'],
  "'": ['\\x26#0?39;', '\\x26apos;'],
};

function unique<T>(items: T[]): T[] {
  return items.filter((item, index) => items.indexOf(item) === index);
}

export function isForFilterOnly(field: { name: string }) {
  return !!(field as { forFilterOnly?: boolean }).forFilterOnly;
}

// getData() puts the validated report params into the request before it calls getTotalModeData().
function getReportParams(request: ConnectorRequest) {
  return JSON.parse(request.configParams.report) as Record<string, string>;
}

function getApiMethod(request: ConnectorRequest) {
  const { apiModule, apiAction } = getReportParams(request);
  return `${apiModule}.${apiAction}`;
}

function withTotalsSourceReport(request: ConnectorRequest) {
  const sourceAction = TOTALS_SOURCE_ACTIONS[getApiMethod(request)];
  if (!sourceAction) {
    return request;
  }

  const report = JSON.stringify({ ...getReportParams(request), apiAction: sourceAction });
  return { ...request, configParams: { ...request.configParams, report } };
}

function isTotalModeEnabled(request: ConnectorRequest) {
  if (['0', 'off', 'false'].includes(`${env.TOTALS_MODE}`.toLowerCase())) {
    return false;
  }

  const disabled = request.configParams.disable_report_totals as unknown;
  if (disabled === true || disabled === 'true') {
    return false;
  }

  const apiMethod = getApiMethod(request);
  return !/\.get$/.test(apiMethod)
    && apiMethod !== 'MultiSites.getAll'
    && !TOTALS_UNSUPPORTED_METHODS.includes(apiMethod);
}

function toFilterRegExp(filter: LookerFilter): RegExp | null {
  const value = (filter.values || [])[0];
  if (typeof value !== 'string') {
    return null;
  }

  try {
    return new RegExp(filter.operator === 'REGEXP_EXACT_MATCH' ? `^(?:${value})$` : value, 'u');
  } catch (e) {
    return null;
  }
}

function toValueMatcher(filter: LookerFilter): ((rawValue: unknown) => boolean) | null {
  const matcher = FILTER_MATCHERS[filter.operator];
  const regExp = filter.operator.startsWith('REGEXP_') ? toFilterRegExp(filter) : undefined;
  if (!matcher || regExp === null) {
    return null;
  }

  const values = filter.values || [];
  return (rawValue) => {
    const value = rawValue === null || typeof rawValue === 'undefined' || rawValue === false ? null : `${rawValue}`;
    const result = matcher(value, values, regExp);
    return filter.type === 'EXCLUDE' ? !result : result;
  };
}

function toRowMatcher(filters: LookerFilters): RowMatcher | null {
  const groups = filters.map((orGroup) => orGroup.map((filter) => ({
    fieldName: filter.fieldName,
    matches: toValueMatcher(filter),
  })));
  if (groups.some((group) => group.some(({ matches }) => !matches))) {
    return null;
  }

  return (row) => groups.every((group) => group.some(({ fieldName, matches }) => matches(row[fieldName])));
}

function toHex(char: string) {
  return char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
}

function escapeForPcre(value: string) {
  return value
    .replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')
    .replace(/[&'"<>\r\n\0]/g, (char) => `\\x${toHex(char)}`);
}

function percentEncodedPattern(char: string) {
  let encoded = encodeURIComponent(char);
  if (encoded === char) {
    encoded = `%${toHex(char)}`;
  }
  return encoded.replace(/[A-F]/g, (hex) => `[${hex}${hex.toLowerCase()}]`);
}

function toStoredValuePattern(value: string) {
  return Array.from(value).map((char) => {
    if (/[A-Za-z0-9]/.test(char)) {
      return char;
    }
    const variants = [escapeForPcre(char), percentEncodedPattern(char), ...(HTML_ENTITY_VARIANTS[char] || [])];
    if (char === ' ') {
      variants.push('\\+');
    }
    return `(?:${variants.join('|')})`;
  }).join('');
}

function filterToPatternCondition(filter: LookerFilter): string | null {
  const values = filter.values || [];
  if (filter.operator !== 'IS_NULL' && (!values.length || values.some((v) => typeof v !== 'string' || v === ''))) {
    return null;
  }

  let condition: string;
  switch (filter.operator) {
    case 'EQUALS':
      condition = `${toStoredValuePattern(values[0])}\\z`;
      break;
    case 'IN_LIST':
      condition = `(?:${values.map(toStoredValuePattern).join('|')})\\z`;
      break;
    case 'CONTAINS':
      condition = `[\\s\\S]*?${toStoredValuePattern(values[0])}`;
      break;
    case 'IS_NULL':
      condition = '\\z';
      break;
    default:
      return null;
  }

  return filter.type === 'EXCLUDE' ? `(?!${condition})` : `(?=${condition})`;
}

function filtersToPattern(filters: LookerFilters, summaryRowMatches?: boolean): string | null {
  const groups: string[] = [];
  for (const orGroup of filters) {
    const conditions = orGroup.map(filterToPatternCondition);
    if (conditions.some((condition) => condition === null)) {
      return null;
    }
    groups.push(conditions.length === 1 ? conditions[0] : `(?:${conditions.join('|')})`);
  }

  let condition = groups.join('');
  if (typeof summaryRowMatches === 'boolean') {
    condition = `(?!${SUMMARY_ROW_LABEL_PATTERN})${condition}`;
    if (summaryRowMatches) {
      condition = `(?:${SUMMARY_ROW_LABEL_PATTERN}|${condition})`;
    }
  }

  const pattern = `(?-i)^${condition}`;
  return pattern.length > MAX_FILTER_PATTERN_LENGTH ? null : pattern;
}

function getFilterFieldNames(filters: LookerFilters): string[] {
  return unique(filters.reduce((names, orGroup) => names.concat(orGroup.map(({ fieldName }) => fieldName)), [] as string[]));
}

function getExtremeColumns(fields: { name: string }[]) {
  return fields.map(({ name }) => name).filter((name) => EXTREME_COLUMN_PATTERN.test(name));
}

function dateKey(row: DataTableRow) {
  return `${row.date ?? ''}`;
}

function groupRowsByDate(rows: DataTableRow[]) {
  const groups: Record<string, DataTableRow[]> = {};
  rows.forEach((row) => {
    const key = dateKey(row);
    groups[key] = groups[key] || [];
    groups[key].push(row);
  });
  return groups;
}

function getRowLimit(request: ConnectorRequest) {
  const limit = parseInt(`${request.configParams.filter_limit ?? ''}`, 10);
  return limit > 0 ? limit : null;
}

function getRowsWithinLimit(
  request: ConnectorRequest,
  columns: string[],
  params: Record<string, string>,
): DataTableRow[] | null {
  const rows = getReportData(request, [], getReportParams(request), columns, { ...params, filter_truncate: undefined }) as DataTableRow[];
  const limit = getRowLimit(request);
  if (limit && Object.values(groupRowsByDate(rows)).some((dateRows) => dateRows.length >= limit)) {
    debugLog('getRowsWithinLimit(): the matching rows reach the default row limit', limit);
    return null;
  }
  return rows;
}

function getCheckColumnCandidates(reportMetadata: Api.ReportMetadata) {
  const metrics = Object.keys(reportMetadata.metrics || {}).filter((name) => !NON_ADDITIVE_METRIC_PATTERN.test(name));
  const preferred = PREFERRED_CHECK_COLUMNS.filter((name) => metrics.includes(name));
  const candidates = [...preferred, ...metrics.filter((name) => !preferred.includes(name))];
  return candidates.slice(0, MAX_CHECK_COLUMNS);
}

function sumColumn(rows: DataTableRow[], column: string) {
  return rows.reduce((sum, row) => sum + (parseFloat(row[column] as string) || 0), 0);
}

function totalsMatchRows(totals: DataTableRow[], rows: DataTableRow[], column: string) {
  const rowsByDate = groupRowsByDate(rows);
  if (totals.length !== Object.keys(rowsByDate).length) {
    return false;
  }
  return totals.every((total) => {
    const expected = sumColumn(rowsByDate[dateKey(total)] || [], column);
    const actual = parseFloat(total[column] as string) || 0;
    return Math.abs(actual - expected) <= Math.max(0.01, Math.abs(expected) * 0.0001);
  });
}

function applyRowExtremes(totals: DataTableRow[], rows: DataTableRow[], columns: string[]): DataTableRow[] {
  if (!columns.length) {
    return totals;
  }

  const rowsByDate = groupRowsByDate(rows);
  return totals.map((total) => {
    const result = { ...total };
    const dateRows = rowsByDate[dateKey(total)] || [];
    columns.forEach((column) => {
      const values = dateRows.map((row) => parseFloat(row[column] as string)).filter((v) => !Number.isNaN(v));
      if (values.length) {
        const pick = column.startsWith('max_') ? Math.max : Math.min;
        result[column] = values.reduce((acc, v) => pick(acc, v));
      }
    });
    return result;
  });
}

function doesSummaryRowMatch(request: ConnectorRequest, filters: LookerFilters, fieldName: string): boolean | null {
  const matchesRow = toRowMatcher(filters);
  if (!matchesRow) {
    return null;
  }

  const summaryRows = getReportData(request, [], getReportParams(request), ['label'], {
    flat: '0',
    filter_column: 'label',
    filter_pattern: `^${SUMMARY_ROW_LABEL_PATTERN}`,
    filter_truncate: undefined,
  }) as DataTableRow[];

  return summaryRows.length > 0 && matchesRow({ [fieldName]: summaryRows[0].label } as DataTableRow);
}

function getPatternFilteredTotals(
  request: ConnectorRequest,
  filters: LookerFilters,
  displayFields: { name: string }[],
  reportMetadata: Api.ReportMetadata,
): TotalModeResult | null {
  const filterFieldNames = getFilterFieldNames(filters);
  if (filterFieldNames.length !== 1) {
    return null;
  }

  let pattern = filtersToPattern(filters);
  if (pattern === null) {
    return null;
  }

  const fieldName = filterFieldNames[0];
  const apiMethod = getApiMethod(request);
  if (fieldName === 'label' && (STORED_LABEL_COLUMNS[apiMethod] || PATTERN_TOTALS_UNSUPPORTED_METHODS.includes(apiMethod))) {
    return null;
  }

  const isTopLevelDimension = !!reportMetadata.dimensions && Object.keys(reportMetadata.dimensions)[0] === fieldName;
  if (!isTopLevelDimension && FLAT_TOTALS_UNSUPPORTED_METHODS.includes(apiMethod)) {
    return null;
  }

  if (isTopLevelDimension) {
    const summaryRowMatches = doesSummaryRowMatch(request, filters, fieldName);
    pattern = summaryRowMatches === null ? null : filtersToPattern(filters, summaryRowMatches);
    if (pattern === null) {
      return null;
    }
  }

  const params = isTopLevelDimension
    ? { flat: '0', filter_column: 'label', filter_pattern: pattern }
    : { ...FLAT_TOTAL_PARAMS, filter_column: fieldName, filter_pattern: pattern };

  const totals = getReportData(request, displayFields, getReportParams(request), [], { ...params, filter_truncate: '0' }) as DataTableRow[];
  const extremeColumns = isTopLevelDimension ? [] : getExtremeColumns(displayFields);
  if (!totals.length || !extremeColumns.length) {
    return { reportData: totals, filtersApplied: true };
  }

  const rows = getRowsWithinLimit(request, ['label', ...extremeColumns], params);
  if (!rows) {
    return null;
  }

  return { reportData: applyRowExtremes(totals, rows, extremeColumns), filtersApplied: true };
}

function getLabelListFilteredTotals(
  request: ConnectorRequest,
  filters: LookerFilters,
  displayFields: { name: string }[],
  reportMetadata: Api.ReportMetadata,
): TotalModeResult | null {
  if (FLAT_TOTALS_UNSUPPORTED_METHODS.includes(getApiMethod(request))) {
    return null;
  }

  const matchesRow = toRowMatcher(filters);
  if (!matchesRow) {
    return null;
  }

  const filterFieldNames = getFilterFieldNames(filters);
  const checkColumns = getCheckColumnCandidates(reportMetadata);
  const extremeColumns = getExtremeColumns(displayFields);
  const patternColumn = STORED_LABEL_COLUMNS[getApiMethod(request)] || 'label';

  const rows = getRowsWithinLimit(
    request,
    unique(['label', patternColumn, ...filterFieldNames, ...checkColumns, ...extremeColumns]),
    FLAT_TOTAL_PARAMS,
  );
  if (!rows) {
    return null;
  }
  if (rows.length && filterFieldNames.some((name) => rows.every((row) => typeof row[name] === 'undefined'))) {
    return null;
  }

  const matchingRows = rows.filter(matchesRow);
  if (!matchingRows.length) {
    return { reportData: [], filtersApplied: true };
  }

  if (matchingRows.some((row) => typeof row[patternColumn] === 'undefined' || row[patternColumn] === null)) {
    debugLog('getLabelListFilteredTotals(): a matching row has no value in the pattern column', patternColumn);
    return null;
  }

  const labels = unique(matchingRows.map((row) => `${row[patternColumn]}`));
  const pattern = `(?-i)^(?:${labels.map(toStoredValuePattern).join('|')})$`;
  if (pattern.length > MAX_FILTER_PATTERN_LENGTH) {
    return null;
  }

  const checkColumn = checkColumns.find((name) => matchingRows.some((row) => typeof row[name] !== 'undefined'));
  if (!checkColumn) {
    debugLog('getLabelListFilteredTotals(): no check column is present in the matching rows', checkColumns);
    return null;
  }

  const totals = getReportData(request, displayFields, getReportParams(request), checkColumns, {
    ...FLAT_TOTAL_PARAMS,
    filter_truncate: '0',
    filter_column: patternColumn,
    filter_pattern: pattern,
  }) as DataTableRow[];

  if (!totalsMatchRows(totals, matchingRows, checkColumn)) {
    debugLog('getLabelListFilteredTotals(): merged total does not match the matching rows', checkColumn);
    return null;
  }

  return { reportData: applyRowExtremes(totals, matchingRows, extremeColumns), filtersApplied: true };
}

export function getTotalModeData(
  request: ConnectorRequest,
  fields: GoogleAppsScript.Data_Studio.Fields,
  requestedFields: { name: string }[],
  reportMetadata: Api.ReportMetadata,
): TotalModeResult | null {
  if (!isTotalModeEnabled(request)) {
    return null;
  }

  const displayFields = requestedFields.filter((f) => !isForFilterOnly(f));
  const hasReportDimension = displayFields.some(({ name }) => !DATE_DIMENSIONS[name] && fields.getFieldById(name).isDimension());
  if (hasReportDimension) {
    return null;
  }

  const filters = request.dimensionsFilters || [];
  if (!filters.length) {
    const sourceRequest = withTotalsSourceReport(request);
    return {
      reportData: getReportData(sourceRequest, displayFields, getReportParams(sourceRequest), [], { filter_truncate: '0', flat: '0' }) as DataTableRow[],
      filtersApplied: false,
    };
  }

  const canApplyFilters = filters.every((orGroup) => orGroup.every((filter) => !!FILTER_MATCHERS[filter.operator]
    && !!fields.getFieldById(filter.fieldName)
    && fields.getFieldById(filter.fieldName).isDimension()
    && !DATE_DIMENSIONS[filter.fieldName]));
  if (!canApplyFilters) {
    return null;
  }

  return getPatternFilteredTotals(request, filters, displayFields, reportMetadata)
    || getLabelListFilteredTotals(request, filters, displayFields, reportMetadata);
}
