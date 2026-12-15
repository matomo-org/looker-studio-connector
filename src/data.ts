/**
 * Matomo - free/libre analytics platform
 *
 * @link https://matomo.org
 * @license http://www.gnu.org/licenses/gpl-3.0.html GPL v3 or later
 */

import dayjs from 'dayjs/esm';
import weekOfYear from 'dayjs/esm/plugin/weekOfYear';
import cc, { ConnectorParams } from './connector';
import * as Api from './api';
import env from './env';
import {
  throwUserError,
  throwUnexpectedError,
  callWithUserFriendlyErrorHandling,
} from './error';
import { DataTableRow } from './api';
import { debugLog } from './log';
import { getReportMetadata } from './config';
import { getTotalModeData, isForFilterOnly } from './totals';

dayjs.extend(weekOfYear);

/** Parse the saved report selection as untrusted input and constrain it to a
 * report variant and parameter values Matomo advertises for this site. */
export function getValidatedReportParams(idSite: string, report: string): Record<string, string> {
  let supplied: Record<string, unknown>;
  try {
    supplied = JSON.parse(report);
  } catch (e) {
    throwUserError('The selected Matomo report is invalid. Please reconfigure the connector.');
  }
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)
    || typeof supplied.apiModule !== 'string' || typeof supplied.apiAction !== 'string') {
    throwUserError('The selected Matomo report is invalid. Please reconfigure the connector.');
  }

  // The short-lived cache bounds how long report availability can be stale.
  const candidates = getReportMetadata(idSite).reportMetadata.filter((candidate) =>
    candidate.module === supplied.apiModule && candidate.action === supplied.apiAction);
  if (!candidates.length) {
    throwUserError('The selected Matomo report is not available for this site. Please reconfigure the connector.');
  }

  // Methods can be advertised with multiple valid parameter sets.
  const suppliedParamNames = Object.keys(supplied).filter((key) => key !== 'apiModule' && key !== 'apiAction');
  const metadata = candidates.find((candidate) => {
    const allowedNames = Object.keys(candidate.parameters || {});
    return suppliedParamNames.length === allowedNames.length
      && suppliedParamNames.every((key) => allowedNames.includes(key)
        && ['string', 'number', 'boolean'].includes(typeof supplied[key])
        && String(supplied[key]) === String(candidate.parameters[key]));
  });
  if (!metadata) {
    throwUserError('The selected Matomo report contains unsupported parameters. Please reconfigure the connector.');
  }

  const allowed = metadata.parameters || {};
  const normalized: Record<string, string> = {
    apiModule: metadata.module,
    apiAction: metadata.action,
  };
  Object.entries(supplied).forEach(([key, value]) => {
    if (key === 'apiModule' || key === 'apiAction') return;
    if (!Object.prototype.hasOwnProperty.call(allowed, key)
      || (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')) {
      throwUserError('The selected Matomo report contains unsupported parameters. Please reconfigure the connector.');
    }
    normalized[key] = String(value);
  });
  return normalized;
}

const pastScriptRuntimeLimitErrorMessage = 'It\'s taking too long to get the requested data. This may be a momentary issue with '
  + 'your Matomo, but if it continues to occur for this report, then you may be requesting too much data. In this '
  + 'case, limit the data you are requesting to see it in Looker Studio.';

const MATOMO_SEMANTIC_TYPE_TO_LOOKER_MAPPING = {
  'dimension': cc.FieldType.TEXT,
  'binary': cc.FieldType.TEXT,
  'text': cc.FieldType.TEXT,
  'enum': cc.FieldType.TEXT,
  'money': 'currency',
  'byte': cc.FieldType.NUMBER,
  'duration_ms': cc.FieldType.DURATION,
  'duration_s': cc.FieldType.DURATION,
  'number': cc.FieldType.NUMBER,
  'float': cc.FieldType.NUMBER,
  'url': cc.FieldType.URL,
  'date': cc.FieldType.YEAR_MONTH_DAY,
  'time': cc.FieldType.TEXT,
  'datetime': cc.FieldType.YEAR_MONTH_DAY_SECOND,
  'timestamp': cc.FieldType.YEAR_MONTH_DAY_SECOND,
  'bool': cc.FieldType.BOOLEAN,
  'percent': cc.FieldType.PERCENT,
  'unspecified': cc.FieldType.TEXT,
};

export const DATE_DIMENSIONS = {
  date: {
    name: 'Date',
    type: cc.FieldType.YEAR_MONTH_DAY,
    daysInPeriod: 1,
  },
  date_month: {
    name: 'Month',
    type: cc.FieldType.YEAR_MONTH,
    daysInPeriod: 30,
  },
  date_week: {
    name: 'Week (Mon - Sun)',
    type: cc.FieldType.YEAR_WEEK,
    daysInPeriod: 7,
  },
  date_year: {
    name: 'Year',
    type: cc.FieldType.YEAR,
    daysInPeriod: 365,
  },
};

// exported for tests
export function getMatomoSemanticTypeToLookerMapping() {
  return MATOMO_SEMANTIC_TYPE_TO_LOOKER_MAPPING;
}

function mapMatomoSemanticTypeToLooker(matomoType: string, siteCurrencyCode: string) {
  let mapped = MATOMO_SEMANTIC_TYPE_TO_LOOKER_MAPPING[matomoType] || cc.FieldType.TEXT;
  if (mapped === 'currency') {
    // NOTE: not all currencies supported in Matomo are supported by looker studio
    mapped = cc.FieldType[`CURRENCY_${siteCurrencyCode.toUpperCase()}`] || cc.FieldType.NUMBER;
  }
  return mapped;
}

function getReportMetadataAndGoalsAndCurrency(
  request: GoogleAppsScript.Data_Studio.Request<ConnectorParams>,
  reportParams: Record<string, string>,
) {
  const idSite = request.configParams.idsite;
  const segment = request.configParams.segment || '';

  let apiParameters: Record<string, string> = {};
  Object.entries(reportParams).forEach(([k, v]) => {
    if (k === 'apiModule' || k === 'apiAction') {
      return;
    }

    apiParameters[`apiParameters[${k}]`] = v;
  });

  const response = Api.fetchAll(
    [
      {
        method: 'API.getMetadata',
        params: {
          apiModule: reportParams.apiModule,
          apiAction: reportParams.apiAction,
          ...apiParameters,
          idSite: `${idSite}`,
          period: 'day',
          date: 'today',
          language: request.configParams.language || Session.getActiveUserLocale(),
          segment,
        },
      },
      {
        method: 'Goals.getGoals',
        params: {
          idSite: `${idSite}`,
          period: 'day',
          date: 'today',
        },
      },
      {
        method: 'SitesManager.getSiteFromId',
        params: { idSite: `${idSite}` },
      },
    ],
    { throwOnFailedRequest: true }
  );

  let result = response[0] as Api.ReportMetadata;
  if (Array.isArray(result)) {
    result = result[0] as Api.ReportMetadata;
  }

  if ((result as any).value === false) {
    result = null;
  }

  const goals = response[1] as Record<string, Api.Goal>;

  const siteCurrency = (response[2] as Api.Site).currency;

  return { reportMetadata: result, goals, siteCurrency };
}

function getMatomoPeriodDateRange(period: string, date: string) {
  const dateObj = new Date(date);

  if (period === 'day') {
    return [dateObj, dateObj];
  }

  if (period === 'week') {
    const daysToMonday = (dateObj.getDay() + 6) % 7;

    const startWeek = new Date(dateObj.getTime());
    startWeek.setDate(dateObj.getDate() - daysToMonday);

    const endWeek = new Date(startWeek.getTime());
    endWeek.setDate(startWeek.getDate() + 6);

    return [startWeek, endWeek];
  }

  if (period === 'month') {
    const startMonth = new Date(dateObj.getTime());
    startMonth.setDate(1);

    const endMonth = new Date(dateObj.getTime());
    endMonth.setDate(1);
    endMonth.setMonth(endMonth.getMonth() + 1);
    endMonth.setDate(0);

    return [startMonth, endMonth];
  }

  if (period === 'year') {
    const startYear = new Date(dateObj.getTime());
    startYear.setMonth(0);
    startYear.setDate(1);

    const endYear = new Date(dateObj.getTime());
    endYear.setMonth(12);
    endYear.setDate(0);

    return [startYear, endYear];
  }

  throw new Error(`unknown matomo period ${period}`);
}

// exported for tests
export function detectMatomoPeriodFromRange(dateRange: GoogleAppsScript.Data_Studio.DateRange) {
  const startDateTime = (new Date(dateRange.startDate)).getTime();
  const endDateTime = (new Date(dateRange.endDate)).getTime();

  const standardMatomoPeriods = ['day', 'week', 'month', 'year'];
  const periodMatch = standardMatomoPeriods.find((period) => {
    const [matomoPeriodStart, matomoPeriodEnd] = getMatomoPeriodDateRange(period, dateRange.startDate);
    return startDateTime === matomoPeriodStart.getTime() && endDateTime === matomoPeriodEnd.getTime();
  });
  return periodMatch;
}

export function getReportData(
  request: GoogleAppsScript.Data_Studio.Request<ConnectorParams>,
  requestedFields: { name: string }[],
  validatedReportParams: Record<string, string>,
  extraColumns: string[] = [],
  extraParams: Record<string, string> = {},
) {
  const idSite = request.configParams.idsite;
  const segment = request.configParams.segment || '';

  let filter_truncate = -1;
  if (request.configParams.filter_limit) {
    filter_truncate = parseInt(request.configParams.filter_limit, 10);
    if (filter_truncate <= 0 || Number.isNaN(filter_truncate)) {
      throwUserError(`Invalid default row limit ${filter_truncate} supplied.`);
    }
  }

  const reportParams = { ...validatedReportParams };

  const apiMethod = `${reportParams.apiModule}.${reportParams.apiAction}`;
  if (apiMethod === 'MultiSites.getAll') {
    reportParams.enhanced = '1';
  }

  const SHOW_COLUMNS_UNSUPPORTED_METHODS = [
    'Contents.getContentPieces',
    'Contents.getContentNames',
    'Actions.getPageUrlsFollowingSiteSearch',
  ];

  let showColumns;
  // showColumns does not work correctly with some API methods
  if (!SHOW_COLUMNS_UNSUPPORTED_METHODS.includes(apiMethod)
    && reportParams.apiAction !== 'get' // showColumns does not work for API methods like API.get or VisitFrequency.get
  ) {
    const columns = [...requestedFields.map(({name}) => name), ...extraColumns];
    showColumns = columns.filter((c, i) => columns.indexOf(c) === i).join(',');
  }

  let rowsToFetchAtATime = parseInt(env.MAX_ROWS_TO_FETCH_PER_REQUEST, 10) || 100000;

  const dateMetricIfPresent = request.fields && request.fields
    .filter((f) => DATE_DIMENSIONS[f.name])
    .pop(); // always use the last occurrence, since 'date' will be requested along with the other dimension

  let period = 'range';
  let date = `${request.dateRange.startDate},${request.dateRange.endDate}`;

  if (dateMetricIfPresent) {
    period = dateMetricIfPresent.name.split('_')[1] || 'day';

    // note: this calculation is imprecise, but it's good enough for determining row counts
    const MS_IN_DAY = 1000 * 60 * 60 * 24;

    let numberOfPeriods = Math.round(((new Date(request.dateRange.endDate)).getTime() - (new Date(request.dateRange.startDate)).getTime()) / MS_IN_DAY);
    numberOfPeriods = numberOfPeriods / DATE_DIMENSIONS[dateMetricIfPresent.name].daysInPeriod;
    numberOfPeriods = Math.max(numberOfPeriods, 1);

    // if we fetch multiple days, the filter_limit will be applied to every day. so we need to change the rows
    // to fetch to make sure we only select MAX_ROWS_TO_FETCH_PER_REQUEST in total.
    rowsToFetchAtATime = Math.floor(rowsToFetchAtATime / numberOfPeriods);
    rowsToFetchAtATime = Math.max(rowsToFetchAtATime, 1);
  } else {
    const matomoPeriod = detectMatomoPeriodFromRange(request.dateRange);
    if (matomoPeriod) {
      period = matomoPeriod;
      date = request.dateRange.startDate;
    }
  }

  // request report data one large chunk at a time to make sure we don't hit the 50mb HTTP response size limit
  // for apps scripts
  let response: Record<string, DataTableRow[]> = {};

  let offset = 0;

  let hasMoreRowsToFetch = true;
  while (hasMoreRowsToFetch) {
    const limitToUse = filter_truncate < 0 || filter_truncate >= rowsToFetchAtATime ? rowsToFetchAtATime : filter_truncate;

    const params: Record<string, string> = {
      ...reportParams,
      idSite: `${idSite}`,
      period,
      date,
      segment,
      format_metrics: '0',
      flat: '1',
      filter_truncate: filter_truncate <= 0 ? undefined : `${filter_truncate - 1}`,
      filter_limit: `${limitToUse}`,
      filter_offset: `${offset}`,
      showColumns,
      apiModule: undefined,
      apiAction: undefined,
      ...extraParams,
    };

    if (reportParams.apiModule !== 'Goals' && typeof params.idGoal === 'undefined') {
      params.filter_update_columns_when_show_all_goals = '1';
      params.idGoal = '0'; // calculate extra metrics for all goals
    }

    let partialResponseRaw = Api.fetch<DataTableRow[]|Record<string, DataTableRow[]>>(`${reportParams.apiModule}.${reportParams.apiAction}`, params, {
      checkRuntimeLimit: true,
      runtimeLimitAbortMessage: pastScriptRuntimeLimitErrorMessage,
    });

    if (!partialResponseRaw) {
      continue; // request failed in some unknown way
    }

    if ((partialResponseRaw as any).value === false) {
      break; // nothing returned by request
    }

    const partialResponse = dateMetricIfPresent ? partialResponseRaw as Record<string, DataTableRow[]> : { [date]: partialResponseRaw as DataTableRow[] };
    Object.entries(partialResponse).forEach(([date, rows]) => {
      if (!rows) {
        rows = [];
      }

      if (!response[date]) {
        response[date] = [];
      }

      if (dateMetricIfPresent) {
        response[date].push(...rows.map((r) => ({ ...r, date })));
      } else {
        response[date].push(...rows);
      }
    });

    offset += limitToUse;

    hasMoreRowsToFetch = Object.values(partialResponse).some((rows) => rows.length >= limitToUse)
      && (filter_truncate < 0
        || offset < filter_truncate);
  }

  const flattenedResponse = [];
  Object.values(response).forEach((rows) => flattenedResponse.push(...rows));
  return flattenedResponse;
}

function addMetric(fields: GoogleAppsScript.Data_Studio.Fields, id: string, name: string, matomoType: string, siteCurrency: string) {
  let type = mapMatomoSemanticTypeToLooker(matomoType, siteCurrency);

  fields
    .newMetric()
    .setId(id)
    .setName(name)
    .setType(type)
    .setIsReaggregatable(false);
}

function addDimension(fields: GoogleAppsScript.Data_Studio.Fields, id: string, dimension: string) {
  fields
    .newDimension()
    .setId(id)
    .setName(dimension)
    .setType(cc.FieldType.TEXT);
}

function addDateDimensions(
  fields: GoogleAppsScript.Data_Studio.Fields,
  includeOnly: string[] = Object.keys(DATE_DIMENSIONS),
) {
  includeOnly.forEach((id) => {
    if (!DATE_DIMENSIONS[id]) {
      return;
    }

    fields
      .newDimension()
      .setId(id)
      .setName(DATE_DIMENSIONS[id].name)
      .setType(DATE_DIMENSIONS[id].type);
  });
}

function metricsForEachGoal(metrics: Record<string, string>, goals: Record<string, Api.Goal>) {
  const perGoalMetrics = {};
  Object.values(goals).forEach((goal) => {
    Object.entries(metrics).forEach(([id, name]) => {
      const goalMetricId = `goal_${goal.idgoal}_${id}`;
      const goalMetricName = `"${goal.name}" ${name}`;
      perGoalMetrics[goalMetricId] = goalMetricName;
    });
  });
  return perGoalMetrics;
}

function getFieldsFromReportMetadata(reportMetadata: Api.ReportMetadata, goals: Record<string, Api.Goal>, siteCurrency: string, requestedFields?: string[]) {
  const fields = cc.getFields();

  let allMetrics = {
    ...reportMetadata.metrics,
    ...reportMetadata.processedMetrics,
  };

  if (reportMetadata.metricsGoal) {
    allMetrics = { ...allMetrics, ...metricsForEachGoal(reportMetadata.metricsGoal, goals) };
  }

  if (reportMetadata.processedMetricsGoal) {
    allMetrics = { ...allMetrics, ...metricsForEachGoal(reportMetadata.processedMetricsGoal, goals) };
  }

  if (reportMetadata.metricsGoal || reportMetadata.processedMetricsGoal) {
    // add goal specific conversion_rate if not present in metadata, but other goal metrics are
    // (in 4.x-dev, this is removed in the API despite the data being available)
    if (!reportMetadata.metricsGoal?.conversion_rate && !reportMetadata.processedMetricsGoal?.conversion_rate) {
      allMetrics = { ...allMetrics, ...metricsForEachGoal({ 'conversion_rate': 'Conversion Rate' }, goals) };
    }

    reportMetadata.metricTypes = reportMetadata.metricTypes || {};

    // pre 5.1.0, the overall conversions and revenue sum metrics were not present in metadata output,
    // but the data exists in the actual API output
    if (reportMetadata.module !== 'Actions') {
      if (!reportMetadata.metrics?.conversion) {
        allMetrics['nb_conversions'] = 'Conversions';
        reportMetadata.metricTypes['nb_conversions'] = 'number';
      }
      if (!reportMetadata.metrics?.revenue) {
        allMetrics['revenue'] = 'Revenue';
        reportMetadata.metricTypes['revenue'] = 'money';
      }
    }
  }

  if (!requestedFields?.length) {
    if (reportMetadata.dimensions) {
      Object.entries(reportMetadata.dimensions).forEach(([id, name]) => {
        addDimension(fields, id, name);
      });
    } else if (reportMetadata.dimension) {
      addDimension(fields, 'label', reportMetadata.dimension);
    }
  }

  const allFieldsSorted = Object.keys(allMetrics);

  // make sure nb_visits is before unique visitors if it's present so when adding directly to a report, unique visitors
  // won't be the column that gets added (since won't have data for ranges)
  const visitsIndex = allFieldsSorted.indexOf('nb_visits');
  const uniqueVisitorsIndex = allFieldsSorted.indexOf('nb_uniq_visitors');
  if (visitsIndex > 0 && uniqueVisitorsIndex > 0 && uniqueVisitorsIndex < visitsIndex) {
    allFieldsSorted.splice(visitsIndex, 1);
    allFieldsSorted.unshift('nb_visits');
  }

  (requestedFields || allFieldsSorted).forEach((metricId) => {
    if (fields.getFieldById(metricId)) {
      return;
    }

    if (metricId === 'label') {
      if (reportMetadata.dimension) {
        addDimension(fields, 'label', reportMetadata.dimension);
      }
      return;
    }

    if (DATE_DIMENSIONS[metricId]) {
      addDateDimensions(fields, [metricId]);
    }

    if (reportMetadata.dimensions?.[metricId]) {
      addDimension(fields, metricId, reportMetadata.dimensions[metricId]);
      return;
    }

    if (allMetrics[metricId]) {
      let matomoType: string;

      const m = metricId.match(/^goal_\d+_(.*)/)
      if (m) {
        matomoType = reportMetadata.metricTypesGoal?.[m[1]];
      } else {
        matomoType = reportMetadata.metricTypes?.[metricId];
      }
      matomoType = matomoType || 'text';

      addMetric(fields, metricId, allMetrics[metricId], matomoType, siteCurrency);
    } else if (metricId === 'nb_uniq_visitors') {
      // to support showing nb_uniq_visitors for day periods, but not others, we need to make sure
      // the metric appears in the schema no matter what date range is required. which means adding
      // it, even if Matomo doesn't mention it in API.getMetadata output.
      addMetric(fields, 'nb_uniq_visitors', 'Unique Visitors', 'number', siteCurrency);
    }
  });

  return fields;
}

export function getSchema(request: GoogleAppsScript.Data_Studio.Request<ConnectorParams>) {
  return callWithUserFriendlyErrorHandling(`getSchema(${request.configParams?.report})`, () => {
    debugLog('getSchema(): request is', request);

    if (!request.configParams.report) {
      throwUserError('No report was selected when configuring the connector. Please go back and select one.');
    }

    if (request.configParams.filter_limit
      && Number.isNaN(parseInt(request.configParams.filter_limit, 10))
    ) {
      throwUserError(`The "Default Row Limit" entered (${request.configParams.filter_limit}) is not valid. Please enter a valid integer or leave it empty.`);
    }

    const reportParams = getValidatedReportParams(request.configParams.idsite, request.configParams.report);
    const { reportMetadata, goals, siteCurrency } = getReportMetadataAndGoalsAndCurrency(request, reportParams);
    if (!reportMetadata) {
      throwUnexpectedError(new Error(`The "${reportParams.apiModule}.${reportParams.apiAction}" report cannot be found in the Matomo's report metadata. (All params = ${request.configParams.report})`), 'getSchema()');
    }

    const fields = getFieldsFromReportMetadata(reportMetadata, goals, siteCurrency);

    // add Date field to support time series'
    addDateDimensions(fields);

    const result = { schema: fields.build() };

    debugLog('getSchema(): result is', result);

    return result;
  });
}

export function getData(request: GoogleAppsScript.Data_Studio.Request<ConnectorParams>) {
  return callWithUserFriendlyErrorHandling(`getData(${request.configParams?.report})`, () => {
    debugLog('getData(): request is', request);

    if (!request.dateRange
      || !request.dateRange.startDate
      || !request.dateRange.endDate
    ) {
      throwUserError('A date range must be supplied.');
    }

    // Validate once and reuse the result even when metadata exceeds CacheService's limit.
    const reportParams = getValidatedReportParams(request.configParams.idsite, request.configParams.report);
    const { reportMetadata, goals, siteCurrency } = getReportMetadataAndGoalsAndCurrency(request, reportParams);

    const fields = getFieldsFromReportMetadata(reportMetadata, goals, siteCurrency, request.fields?.map((r) => r.name));

    let requestedFields = request.fields;
    if (!requestedFields) {
      requestedFields = fields.asArray().map((f) => ({ name: f.getId() }));
    }
    requestedFields = requestedFields.filter(({ name }) => fields.getFieldById(name));

    // field instances can be garbage collected if we don't request them specifically first
    const requestedFieldObjects = requestedFields.map(({ name }) => fields.getFieldById(name));

    let outputFields = requestedFields;
    let outputFieldObjects = requestedFieldObjects;
    let outputSchema = fields;
    let filtersApplied = false;

    let reportData;
    // Totals mode reads the report from the request, so give it only the validated report.
    const validatedRequest = {
      ...request,
      configParams: { ...request.configParams, report: JSON.stringify(reportParams) },
    };
    const modeData = getTotalModeData(validatedRequest, fields, requestedFields, reportMetadata);
    if (modeData) {
      reportData = modeData.reportData;
      filtersApplied = modeData.filtersApplied;
      if (filtersApplied) {
        outputFields = requestedFields.filter((f) => !isForFilterOnly(f));
        outputSchema = getFieldsFromReportMetadata(reportMetadata, goals, siteCurrency, outputFields.map((r) => r.name));
        outputFieldObjects = outputFields.map(({ name }) => outputSchema.getFieldById(name));
      }
    } else {
      reportData = getReportData(request, requestedFields, reportParams);
    }

    if (reportData === null) {
      throwUnexpectedError(new Error(`The "${reportParams.apiModule}.${reportParams.apiAction}" report cannot be found in the Matomo's report metadata.`), 'getData()');
    }

    // API methods that return DataTable\Simple instances are just one row, not an array of rows, so we wrap them
    // in an array in this case
    reportData = Array.isArray(reportData) ? reportData : [reportData];

    const data = reportData.map((row) => {
      const fieldValues = outputFields
        .map(({ name }, index) => {
          let matomoType = reportMetadata?.metricTypes?.[name];
          if (DATE_DIMENSIONS[name]) {
            matomoType = name;
            name = 'date';
          }

          let value = row[name];
          if (typeof value !== 'undefined'
            && value !== false // edge case that can happen in some report output
          ) {
            // perform any transformations on the value required by the Matomo type
            if (matomoType === 'duration_ms') {
              value = parseInt(value as string, 10) / 1000;
            } else if (matomoType === 'date') {
              // value is in YYYY-MM-DD format, but must be converted to YYYYMMDD
              value = value.toString().replace(/-/g, '');
            } else if (matomoType === 'date_month') {
              // value is in YYYY-MM-DD format, but must be converted to YYYYMM
              value = value.toString().split('-').slice(0, 2).join('');
            } else if (matomoType === 'date_week') {
              // value is in YYYY-MM-DD, but must be converted to YYYYww
              const start = value.split(',')[0];
              value = start.toString().split('-').shift() + dayjs(start).week().toString().padStart(2, '0');
            } else if (matomoType === 'date_year') {
              value = value.toString().split('-').shift();
            } else if (matomoType === 'datetime') {
              // value is in YYYY-MM-DD HH:MM:SS format, but must be converted to YYYYMMDDHHMMSS
              value = value.toString().replace(/[-:\s]/g, '');
            } else if (matomoType === 'timestamp') {
              // value is a timestamp, but must be converted to YYYYMMDDHHMMSS
              const d = new Date(parseInt(value as string, 10));
              value = `${d.getUTCFullYear()}${d.getUTCMonth() + 1}${d.getUTCDate()}${d.getUTCHours()}${d.getUTCMinutes()}${d.getUTCSeconds()}`;
            }

            // NOTE: the value MUST be a string, even if it's declared a number or something else. Looker studio will
            // fumble sometimes when it's not a string (for example, when the metric is marked as a duration) and
            // fail to display the data.
            return `${value}`;
          }

          // no value found
          const field = outputFieldObjects[index];
          if (field.isDimension()
            && request.configParams.filter_limit
            && parseInt(request.configParams.filter_limit, 10) > 0
          ) {
            return row['label'];
          }

          const type = field.getType();
          if (type === cc.FieldType.TEXT) {
            return '';
          }

          return '0';
        });

      return {
        values: fieldValues,
      };
    });

    const result = {
      schema: outputSchema.build(),
      rows: data,
      filtersApplied,
    };

    debugLog('getData(): result is', { ...result, rows: 'redacted' });

    return result;
  });
}
