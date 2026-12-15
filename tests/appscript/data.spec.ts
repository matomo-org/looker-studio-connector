/**
 * Matomo - free/libre analytics platform
 *
 * @link https://matomo.org
 * @license http://www.gnu.org/licenses/gpl-3.0.html GPL v3 or later
 */

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import Clasp from '../utilities/clasp';
import getExpectedResponse from './getExpectedResponse';
import env from '../env';

const DATE_TO_TEST = '2023-02-15';
const RANGE_START_DATE_TO_TEST = '2023-02-15';
const RANGE_END_DATE_TO_TEST = '2023-02-19';

const MATOMO_PERIODS_TO_TEST = {
  week: ['2023-02-13', '2023-02-19'],
  month: ['2023-02-01', '2023-02-28'],
  year: ['2022-01-01', '2022-12-31'],
};

function hasNoMetrics(r) {
  return !r.metrics
    && !r.processedMetrics
    && !r.metricsGoal
    && !r.processedMetricsGoal;
}

describe('data', () => {
  beforeAll(async () => {
    await Clasp.run('setCredentials', {
      userToken: {
        username: env.APPSCRIPT_TEST_MATOMO,
        token: env.APPSCRIPT_TEST_TOKEN,
      },
    });
  });

  afterAll(async () => {
    await Clasp.run('clearEnvInTest');
  });

  describe('getMatomoSemanticTypeToLookerMapping', () => {
    it('should have a mapping for every metric type encountered in Matomo', async () => {
      const mapping = await Clasp.run('getMatomoSemanticTypeToLookerMapping');

      let unrecognizedMetricTypes: string[] = [];
      global.ALL_REPORT_METADATA.forEach((r) => {
        if (!r.metricTypes) {
          return;
        }

        Object.values(r.metricTypes as Record<string, string>).forEach((type) => {
          if (!mapping[type]
            && !unrecognizedMetricTypes.includes(type)
          ) {
            unrecognizedMetricTypes.push(type);
          }
        });
      });

      expect(unrecognizedMetricTypes).toEqual([]);
    });
  });

  describe('detectMatomoPeriodFromRange', () => {
    it('should correctly detect when a requested date range is a single day', async () => {
      const detected = await Clasp.run('detectMatomoPeriodFromRange', {
        startDate: DATE_TO_TEST,
        endDate: DATE_TO_TEST,
      });

      expect(detected).toEqual('day');
    });

    for (let [period, dates] of Object.entries(MATOMO_PERIODS_TO_TEST)) {
      it(`should correctly detect when a requested date range is a ${period} in Matomo`, async () => {
        const detected = await Clasp.run('detectMatomoPeriodFromRange', {
          startDate: dates[0],
          endDate: dates[1],
        });

        expect(detected).toEqual(period);
      });
    }
  });

  describe('getSchema', () => {
    it('should use the configured language', async () => {
      const result = await Clasp.run('getSchema', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Actions', apiAction: 'getPageTitles' }),
          filter_limit: 5,
          language: 'fr',
        },
      });
      expect(result).toEqual(getExpectedResponse(result, 'schema', 'Actions.getPageTitles_withLanguage'));
    });

    it('should report an error if the user does not specify a report', async () => {
      await expect(async () => {
        await Clasp.run('getSchema', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
          },
        });
      }).rejects.toHaveProperty('message', 'Exception'); // actual data studio error message does not appear to be accessible
    });

    it('should report an error if the user specifies a filter_limit that is not an integer', async () => {
      await expect(async () => {
        await Clasp.run('getSchema', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report: JSON.stringify({ apiModule: 'API', apiAction: 'get' }),
            filter_limit: 'skldfjasdf',
          },
        });
      }).rejects.toHaveProperty('message', 'Exception'); // actual data studio error message does not appear to be accessible
    });

    it('should report an error if the (somehow) a non-existant report is specified', async () => {
      await expect(async () => {
        await Clasp.run('getSchema', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report: JSON.stringify({ apiModule: 'Referrers', apiAction: 'getNonexistentReport' }),
          },
        });
      }).rejects.toHaveProperty('message', 'Exception'); // actual data studio error message does not appear to be accessible
    });

    it('should reject a crafted method parameter before requesting API.getMetadata', async () => {
      await expect(async () => Clasp.run('getSchema', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Actions', apiAction: 'getPageTitles', method: 'UsersManager.setUserAccess' }),
        },
      })).rejects.toHaveProperty('message', 'Exception');
    });

    it('should reject a substituted API method', async () => {
      await expect(async () => Clasp.run('getSchema', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'UsersManager', apiAction: 'setUserAccess' }),
        },
      })).rejects.toHaveProperty('message', 'Exception');
    });

    it('should accept a parameterized variant when another variant has no parameters', async () => {
      const parameterizedGoalReport = global.ALL_REPORT_METADATA.find((r) =>
        r.module === 'Goals' && r.action === 'get' && r.parameters
        && Object.prototype.hasOwnProperty.call(r.parameters, 'idGoal'));
      const parameterlessGoalReport = global.ALL_REPORT_METADATA.find((r) =>
        r.module === 'Goals' && r.action === 'get' && !Object.keys(r.parameters || {}).length);
      expect(parameterizedGoalReport).toBeDefined();
      expect(parameterlessGoalReport).toBeDefined();

      const result = await Clasp.run('getSchema', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({
            apiModule: parameterizedGoalReport.module,
            apiAction: parameterizedGoalReport.action,
            ...parameterizedGoalReport.parameters,
          }),
        },
      });
      expect(result).toHaveProperty('schema');
    });

    const methodsTested = {};
    global.ALL_REPORT_METADATA.forEach((r) => {
      if (hasNoMetrics(r)) {
        return;
      }

      const method = `${r.module}.${r.action}`;

      const reportParams = JSON.stringify({ ...r.parameters, apiModule: r.module, apiAction: r.action });
      if (methodsTested[reportParams]) {
        return;
      }

      methodsTested[reportParams] = true;

      if (process.env.ONLY_TEST_METHOD && process.env.ONLY_TEST_METHOD !== method) {
        return;
      }

      const paramsSuffix = r.parameters ? `(${Object.entries(r.parameters).map(([k, v]) => `${k}_${v}`).join('_')})` : '';
      it(`should correctly map the schema for ${method}${paramsSuffix}`, async () => {
        let result = await Clasp.run('getSchema', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report: reportParams,
          },
        });
        expect(result).toEqual(getExpectedResponse(result, 'schema', `${method}${paramsSuffix}`));
      });
    });
  });

  describe('getData', () => {
    it('should reject injected report parameters before making the data request', async () => {
      await expect(async () => Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Actions', apiAction: 'getPageTitles', method: 'UsersManager.setUserAccess' }),
        },
        dateRange: { startDate: DATE_TO_TEST, endDate: DATE_TO_TEST },
      })).rejects.toHaveProperty('message', 'Exception');
    });

    it('should use the configured language', async () => {
      const result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Actions', apiAction: 'getPageTitles' }),
          filter_limit: 5,
          language: 'fr',
        },
        dateRange: {
          startDate: DATE_TO_TEST,
          endDate: DATE_TO_TEST,
        },
      });
      expect(result).toEqual(getExpectedResponse(result, 'data', 'Actions.getPageTitles_withLanguage'));
    });

    it('should use the configured segment', async () => {
      const result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Actions', apiAction: 'getPageTitles' }),
          filter_limit: 5,
          segment: 'countryCode==nz',
        },
        dateRange: {
          startDate: DATE_TO_TEST,
          endDate: DATE_TO_TEST,
        },
      });
      expect(result).toEqual(getExpectedResponse(result, 'data', 'Actions.getPageTitles_withSegment'));
    });

    it('should detect if the script run time is past a certain point and abort with a clear message', async () => {
      await Clasp.setScriptProperties({
        SCRIPT_RUNTIME_LIMIT: '0.01',
        MAX_ROWS_TO_FETCH_PER_REQUEST: '1',
      });

      await expect(async () => {
        await Clasp.run('getData', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report: JSON.stringify({ apiModule: 'API', apiAction: 'get' }),
            filter_limit: 5,
          },
        });
      }).rejects.toHaveProperty('message', 'Exception'); // actual data studio error message does not appear to be accessible
    });

    it('should paginate through results correctly when row count is > MAX_ROWS_TO_FETCH_PER_REQUEST', async () => {
      await Clasp.setScriptProperties({
        MAX_ROWS_TO_FETCH_PER_REQUEST: '1',
      }, true);

      let result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Actions', apiAction: 'getPageUrls' }),
          filter_limit: 5,
        },
        dateRange: {
          startDate: DATE_TO_TEST,
          endDate: DATE_TO_TEST,
        },
      });
      expect(result).toEqual(getExpectedResponse(result, 'data', 'Actions.getPageUrls_withLowMaxRowsToFetchPerRequest'));
    });

    it('should only include requested fields', async () => {
      await Clasp.run('setScriptProperties', {}, true);

      let result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'API', apiAction: 'get' }),
          filter_limit: 5,
        },
        dateRange: {
          startDate: DATE_TO_TEST,
          endDate: DATE_TO_TEST,
        },
        fields: [
          { name: 'nb_visits' },
          { name: 'nb_conversions' },
          { name: 'PagePerformance_domprocessing_time' },
        ],
      });
      expect(result).toEqual(getExpectedResponse(result, 'data', 'API.get_withRequestedFields'));
    });

    it('should correctly include dimension when requested fields contains label', async () => {
      await Clasp.run('setScriptProperties', {}, true);

      let result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Actions', apiAction: 'getPageTitles' }),
          filter_limit: 5,
        },
        dateRange: {
          startDate: DATE_TO_TEST,
          endDate: DATE_TO_TEST,
        },
        fields: [
          { name: 'nb_visits' },
          { name: 'label' }, // check it works when label is not first
          { name: 'nb_hits' },
        ],
      });
      expect(result).toEqual(getExpectedResponse(result, 'data', 'Actions.getPageTitles_withRequestedFields'));
    });

    it('should correctly include dimensions when in requested fields for report w/ multiple dimensions', async () => {
      await Clasp.run('setScriptProperties', {}, true);

      let result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Events', apiAction: 'getName' }),
          filter_limit: 5,
        },
        dateRange: {
          startDate: DATE_TO_TEST,
          endDate: DATE_TO_TEST,
        },
        fields: [
          { name: 'nb_events' },
          { name: 'Events_EventAction' },
          { name: 'Events_EventName' },
          { name: 'max_event_value' },
        ],
      });
      expect(result).toEqual(getExpectedResponse(result, 'data', 'Events.getName_withRequestedFields'));
    });


    it('should return all data when no filter limit is set', async () => {
      await Clasp.setScriptProperties({
        MAX_ROWS_TO_FETCH_PER_REQUEST: '500',
      }, true);

      let result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Actions', apiAction: 'getPageUrls' }),
        },
        dateRange: {
          startDate: '2024-02-13',
          endDate: '2024-02-13',
        },
      });

      expect((result as any).rows).toHaveLength(1080);

      const otherRow = (result as any).rows.find((r) => r.values[0] === 'Others');
      expect(otherRow).toBeFalsy();
    }, 300000);

    it('should fail gracefully when no dateRange is specified', async () => {
      await Clasp.setScriptProperties({}, true);

      await expect(async () => {
        await Clasp.run('getData', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report: JSON.stringify({ apiModule: 'API', apiAction: 'get' }),
            filter_limit: 5,
          },
        });
      }).rejects.toHaveProperty('message', 'Exception'); // actual data studio error message does not appear to be accessible
    });

    for (let limit of ['-1', '0', 'sadlfjk']) {
      it(`should fail if an invalid filter_limit is specified (${limit})`, async () => {
        await expect(async () => {
          await Clasp.run('getData', {
            configParams: {
              idsite: env.APPSCRIPT_TEST_IDSITE,
              report: JSON.stringify({ apiModule: 'API', apiAction: 'get' }),
              filter_limit: limit,
            },
            dateRange: {
              startDate: '2024-02-13',
              endDate: '2024-02-13',
            },
          });
        }).rejects.toHaveProperty('message', 'Exception'); // actual data studio error message does not appear to be accessible
      });
    }

    it('should report an error if a report can no longer be found in the report metadata', async () => {
      await expect(async () => {
        await Clasp.run('getData', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report: JSON.stringify({ apiModule: 'NonexistentPlugin', apiAction: 'get' }),
            filter_limit: 5,
          },
          dateRange: {
            startDate: RANGE_START_DATE_TO_TEST,
            endDate: RANGE_END_DATE_TO_TEST,
          },
        });
      }).rejects.toHaveProperty('message', 'Exception'); // actual data studio error message does not appear to be accessible
    }, 300000);

    for (let [period, dates] of Object.entries(MATOMO_PERIODS_TO_TEST)) {
      it(`should correctly fetch data when the date range matches a matomo ${period}`, async () => {
        let result = await Clasp.run('getData', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report: JSON.stringify({ apiModule: 'Events', apiAction: 'getName' }),
            filter_limit: 5,
          },
          dateRange: {
            startDate: dates[0],
            endDate: dates[1],
          },
        });
        expect(result).toEqual(getExpectedResponse(result, 'data', `Events.getName_${period}`));
      });
    }

    ['date', 'date_week', 'date_month', 'date_year'].forEach((dimensionName) => {
      it(`should fetch data by day when the ${dimensionName} dimension is requested`, async () => {
        let result = await Clasp.run('getData', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report: JSON.stringify({ apiModule: 'Events', apiAction: 'getName' }),
            filter_limit: 5,
          },
          dateRange: {
            startDate: RANGE_START_DATE_TO_TEST,
            endDate: RANGE_END_DATE_TO_TEST,
          },
          fields: [
            { name: dimensionName },
            { name: 'nb_events' },
            { name: 'Events_EventAction' },
            { name: 'Events_EventName' },
            { name: 'max_event_value' },
          ],
        });
        expect(result).toEqual(getExpectedResponse(result, 'data', `Events.getName_withDateDimension_${dimensionName}`));
      });
    });

    it('should paginate correctly when fetch data by day when the date dimension is requested', async () => {
      await Clasp.setScriptProperties({
        MAX_ROWS_TO_FETCH_PER_REQUEST: '1',
      }, true);

      let result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'Events', apiAction: 'getName' }),
          filter_limit: 5,
        },
        dateRange: {
          startDate: RANGE_START_DATE_TO_TEST,
          endDate: RANGE_END_DATE_TO_TEST,
        },
        fields: [
          { name: 'date' },
          { name: 'nb_events' },
          { name: 'Events_EventAction' },
          { name: 'Events_EventName' },
          { name: 'max_event_value' },
        ],
      });
      expect(result).toEqual(getExpectedResponse(result, 'data', 'Events.getName_withDateDimension_date'));
    });

    it('should correctly fetch a single column from a **.get API method', async () => {
      let result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'API', apiAction: 'get' }),
          filter_limit: 5,
        },
        dateRange: {
          startDate: DATE_TO_TEST,
          endDate: DATE_TO_TEST,
        },
        fields: [
          { name: 'bounce_rate' },
        ],
      });
      expect(result).toEqual(getExpectedResponse(result, 'data', `API.get_singleProcessedMetric`));
    });

    it('should correctly fetch data for a date range spanning multiple days', async () => {
      await Clasp.run('setScriptProperties', {}, true);

      let result = await Clasp.run('getData', {
        configParams: {
          idsite: env.APPSCRIPT_TEST_IDSITE,
          report: JSON.stringify({ apiModule: 'API', apiAction: 'get' }),
          filter_limit: 5,
        },
        dateRange: {
          startDate: RANGE_START_DATE_TO_TEST,
          endDate: RANGE_END_DATE_TO_TEST,
        },
      });
      expect(result).toEqual(getExpectedResponse(result, 'data', 'API.get_withMultiDayDateRange'));
    });

    describe('total mode', () => {
      const EVENTS_REPORT = JSON.stringify({ apiModule: 'Events', apiAction: 'getName' });
      const DATE_RANGE = { startDate: RANGE_START_DATE_TO_TEST, endDate: RANGE_END_DATE_TO_TEST };

      type Row = { name: string; action: string; events: number; maxValue: number };

      let referenceRows: Row[];

      async function getReportData(
        report: string,
        fields: { name: string; forFilterOnly?: boolean }[],
        dimensionsFilters?: unknown[][],
        extraConfigParams: Record<string, unknown> = {},
      ): Promise<any> {
        return Clasp.run('getData', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report,
            ...extraConfigParams,
          },
          dateRange: DATE_RANGE,
          fields,
          dimensionsFilters,
        });
      }

      async function getEventsData(
        fields: { name: string; forFilterOnly?: boolean }[],
        dimensionsFilters?: unknown[][],
        extraConfigParams: Record<string, unknown> = {},
      ): Promise<any> {
        return getReportData(EVENTS_REPORT, fields, dimensionsFilters, extraConfigParams);
      }

      function sumEvents(rows: Row[]) {
        return rows.reduce((sum, row) => sum + row.events, 0);
      }

      function sumColumn(result: any, index: number) {
        return result.rows.reduce((sum: number, { values }) => sum + parseFloat(values[index]), 0);
      }

      function filterFor(fieldName: string, values: string[], operator = 'EQUALS', type = 'INCLUDE') {
        return { fieldName, values, operator, type };
      }

      beforeAll(async () => {
        await Clasp.setScriptProperties({}, true);

        const result = await getEventsData([
          { name: 'Events_EventName' },
          { name: 'Events_EventAction' },
          { name: 'nb_events' },
          { name: 'max_event_value' },
        ]);
        referenceRows = result.rows.map(({ values }) => ({
          name: values[0],
          action: values[1],
          events: parseFloat(values[2]),
          maxValue: parseFloat(values[3]),
        }));
      });

      afterAll(async () => {
        await Clasp.setScriptProperties({}, true);
      });

      it('should have reference rows for more than one event name and action', () => {
        expect(new Set(referenceRows.map(({ name }) => name)).size).toBeGreaterThan(1);
        expect(new Set(referenceRows.map(({ action }) => action)).size).toBeGreaterThan(1);
      });

      it('should return one total row when no report dimension is requested', async () => {
        const result = await getEventsData([{ name: 'nb_events' }]);

        expect(result.filtersApplied).toBe(false);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0])).toEqual(sumEvents(referenceRows));
      });

      it('should return one total row for each date when only a date dimension is requested', async () => {
        const reference = await getEventsData([
          { name: 'date' },
          { name: 'Events_EventName' },
          { name: 'Events_EventAction' },
          { name: 'nb_events' },
        ]);
        const expected: Record<string, number> = {};
        reference.rows.forEach(({ values }) => {
          expected[values[0]] = (expected[values[0]] || 0) + parseFloat(values[3]);
        });

        const result = await getEventsData([{ name: 'date' }, { name: 'nb_events' }]);

        const actual: Record<string, number> = {};
        result.rows.forEach(({ values }) => {
          expect(actual[values[0]]).toBeUndefined();
          actual[values[0]] = parseFloat(values[1]);
        });
        expect(actual).toEqual(expected);
      });

      it('should apply a filter on the top-level dimension', async () => {
        const { name } = referenceRows[0];

        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }],
          [[filterFor('Events_EventName', [name])]],
        );

        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0])).toEqual(sumEvents(referenceRows.filter((row) => row.name === name)));
      });

      it('should apply a filter on a sub-level dimension and calculate max columns from the matching rows', async () => {
        const { action } = referenceRows[0];
        const notMatching = referenceRows.filter((row) => row.action !== action);

        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'max_event_value' }, { name: 'Events_EventAction', forFilterOnly: true }],
          [[filterFor('Events_EventAction', [action], 'EQUALS', 'EXCLUDE')]],
        );

        expect(notMatching.length).toBeGreaterThan(0);
        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0])).toEqual(sumEvents(notMatching));
        expect(parseFloat(result.rows[0].values[1])).toEqual(Math.max(...notMatching.map(({ maxValue }) => maxValue)));
      });

      it('should apply filters on two dimensions', async () => {
        const pair = referenceRows.find((row) => referenceRows.some(
          (other) => other.name !== row.name && other.action === row.action,
        ));
        expect(pair).toBeDefined();
        const { name, action } = pair;
        const expected = sumEvents(referenceRows.filter((row) => row.name !== name && row.action === action));

        const result = await getEventsData(
          [
            { name: 'nb_events' },
            { name: 'Events_EventName', forFilterOnly: true },
            { name: 'Events_EventAction', forFilterOnly: true },
          ],
          [
            [filterFor('Events_EventName', [name], 'EQUALS', 'EXCLUDE')],
            [filterFor('Events_EventAction', [action])],
          ],
        );

        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0])).toEqual(expected);
      });

      it('should apply an IN_LIST filter', async () => {
        const names = referenceRows
          .map(({ name }) => name)
          .filter((name, index, all) => all.indexOf(name) === index)
          .slice(0, 2);

        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }],
          [[filterFor('Events_EventName', names, 'IN_LIST')]],
        );

        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0])).toEqual(sumEvents(referenceRows.filter((row) => names.includes(row.name))));
      });

      it('should apply a CONTAINS filter', async () => {
        const part = referenceRows[0].name.substring(1);

        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }],
          [[filterFor('Events_EventName', [part], 'CONTAINS')]],
        );

        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0])).toEqual(sumEvents(referenceRows.filter((row) => row.name.includes(part))));
      });

      it.each([
        '&',
        "'",
        'é',
        '(',
        '|',
      ])('should apply filters on an event name that contains %s', async (char) => {
        const name = referenceRows.map((row) => row.name).find((value) => value.includes(char));
        expect(name).toBeDefined();
        const part = name.substring(name.indexOf(char), name.indexOf(char) + 3);
        const fields = [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }];

        const equals = await getEventsData(fields, [[filterFor('Events_EventName', [name])]]);
        const excluded = await getEventsData(fields, [[filterFor('Events_EventName', [name], 'EQUALS', 'EXCLUDE')]]);
        const contains = await getEventsData(fields, [[filterFor('Events_EventName', [part], 'CONTAINS')]]);

        expect(equals.filtersApplied).toBe(true);
        expect(parseFloat(equals.rows[0].values[0])).toEqual(sumEvents(referenceRows.filter((row) => row.name === name)));
        expect(excluded.filtersApplied).toBe(true);
        expect(parseFloat(excluded.rows[0].values[0])).toEqual(sumEvents(referenceRows.filter((row) => row.name !== name)));
        expect(contains.filtersApplied).toBe(true);
        expect(parseFloat(contains.rows[0].values[0])).toEqual(sumEvents(referenceRows.filter((row) => row.name.includes(part))));
      });

      it('should apply an OR group on one dimension', async () => {
        const [first, second] = referenceRows
          .map(({ name }) => name)
          .filter((name, index, all) => all.indexOf(name) === index);

        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }],
          [[filterFor('Events_EventName', [first]), filterFor('Events_EventName', [second])]],
        );

        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0]))
          .toEqual(sumEvents(referenceRows.filter((row) => row.name === first || row.name === second)));
      });

      it('should apply an OR group on two dimensions', async () => {
        const { name } = referenceRows[0];
        const { action } = referenceRows.find((row) => row.name !== name);

        const result = await getEventsData(
          [
            { name: 'nb_events' },
            { name: 'Events_EventName', forFilterOnly: true },
            { name: 'Events_EventAction', forFilterOnly: true },
          ],
          [[filterFor('Events_EventName', [name]), filterFor('Events_EventAction', [action])]],
        );

        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0]))
          .toEqual(sumEvents(referenceRows.filter((row) => row.name === name || row.action === action)));
      });

      it.each([
        'INCLUDE',
        'EXCLUDE',
      ])('should apply an %s IS_NULL filter', async (type) => {
        const expected = referenceRows.filter((row) => (type === 'INCLUDE') === !row.action);

        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventAction', forFilterOnly: true }],
          [[filterFor('Events_EventAction', [], 'IS_NULL', type)]],
        );

        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(expected.length ? 1 : 0);
        expect(sumColumn(result, 0)).toEqual(sumEvents(expected));
      });

      it.each([
        ['VisitTime', 'getVisitInformationPerServerTime'],
        ['VisitorInterest', 'getNumberOfVisitsPerPage'],
      ])('should apply filters to the labels that %s.%s shows', async (apiModule, apiAction) => {
        const report = JSON.stringify({ apiModule, apiAction });
        const reference = await getReportData(report, [{ name: 'label' }, { name: 'nb_visits' }]);
        const rows = reference.rows.map(({ values }) => ({ label: values[0], visits: parseFloat(values[1]) }));
        const label = rows.find((row) => row.visits > 0)?.label;
        expect(label).toBeDefined();
        const fields = [{ name: 'nb_visits' }, { name: 'label', forFilterOnly: true }];

        const equals = await getReportData(report, fields, [[filterFor('label', [label])]]);
        const excluded = await getReportData(report, fields, [[filterFor('label', [label], 'EQUALS', 'EXCLUDE')]]);

        const sumVisits = (matching: typeof rows) => matching.reduce((sum, row) => sum + row.visits, 0);
        expect(equals.filtersApplied).toBe(true);
        expect(parseFloat(equals.rows[0].values[0])).toEqual(sumVisits(rows.filter((row) => row.label === label)));
        expect(excluded.filtersApplied).toBe(true);
        expect(parseFloat(excluded.rows[0].values[0])).toEqual(sumVisits(rows.filter((row) => row.label !== label)));
      });

      it('should apply a filter on a page title that contains %', async () => {
        const report = JSON.stringify({ apiModule: 'Actions', apiAction: 'getPageTitles' });
        const reference = await getReportData(report, [{ name: 'label' }, { name: 'nb_hits' }]);
        const title = reference.rows.map(({ values }) => values[0]).find((value) => value.includes('%'));
        expect(title).toBeDefined();

        const result = await getReportData(
          report,
          [{ name: 'nb_hits' }, { name: 'label', forFilterOnly: true }],
          [[filterFor('label', [title])]],
        );

        expect(result.filtersApplied).toBe(true);
        expect(parseFloat(result.rows[0].values[0])).toEqual(reference.rows
          .filter(({ values }) => values[0] === title)
          .reduce((sum: number, { values }) => sum + parseFloat(values[1]), 0));
      });

      it('should return no rows when no row matches the filter', async () => {
        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }],
          [[filterFor('Events_EventName', ['no event has this name'])]],
        );

        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(0);
      });

      it('should apply a filter when the Default Row Limit is set', async () => {
        const { name } = referenceRows[0];

        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }],
          [[filterFor('Events_EventName', [name])]],
          { filter_limit: 1 },
        );

        expect(result.filtersApplied).toBe(true);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0])).toEqual(sumEvents(referenceRows.filter((row) => row.name === name)));
      });

      it('should let Looker Studio apply a regular expression filter when the rows reach the Default Row Limit', async () => {
        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }],
          [[filterFor('Events_EventName', ['.'], 'REGEXP_PARTIAL_MATCH')]],
          { filter_limit: 1 },
        );

        expect(result.filtersApplied).toBe(false);
      });

      it('should use the Channel Type total for All Channels', async () => {
        const reference = await getReportData(
          JSON.stringify({ apiModule: 'Referrers', apiAction: 'getReferrerType' }),
          [{ name: 'label' }, { name: 'nb_visits' }],
        );

        const result = await getReportData(
          JSON.stringify({ apiModule: 'Referrers', apiAction: 'getAll' }),
          [{ name: 'nb_visits' }],
        );

        expect(reference.rows.length).toBeGreaterThan(0);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0])).toEqual(sumColumn(reference, 1));
      });

      it('should return one total row for a Contents report', async () => {
        const report = JSON.stringify({ apiModule: 'Contents', apiAction: 'getContentNames' });
        const reference = await getReportData(report, [{ name: 'label' }, { name: 'nb_impressions' }]);

        const result = await getReportData(report, [{ name: 'nb_impressions' }]);

        expect(reference.rows.length).toBeGreaterThan(0);
        expect(result.rows).toHaveLength(1);
        expect(parseFloat(result.rows[0].values[0])).toEqual(sumColumn(reference, 1));
      });

      it('should apply a regular expression filter to the labels that Looker Studio shows', async () => {
        const prefix = referenceRows[0].name.substring(0, 3);
        const regExp = `^${prefix.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')}`;

        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }],
          [[filterFor('Events_EventName', [regExp], 'REGEXP_PARTIAL_MATCH')]],
        );

        expect(result.filtersApplied).toBe(true);
        expect(parseFloat(result.rows[0].values[0]))
          .toEqual(sumEvents(referenceRows.filter((row) => row.name.startsWith(prefix))));
      });

      it.each([
        '(?i)cart',
        'cart\\z',
        '\\pL',
        '[[:digit:]]',
      ])('should let Looker Studio apply the regular expression filter %s', async (regExp) => {
        const result = await getEventsData(
          [{ name: 'nb_events' }, { name: 'Events_EventName', forFilterOnly: true }],
          [[filterFor('Events_EventName', [regExp], 'REGEXP_PARTIAL_MATCH')]],
        );

        expect(result.filtersApplied).toBe(false);
      });

      it('should return the report rows when the disable_report_totals setting is selected', async () => {
        const result = await getEventsData([{ name: 'nb_events' }], undefined, { disable_report_totals: true });

        expect(result.filtersApplied).toBe(false);
        expect(result.rows).toHaveLength(referenceRows.length);
      });

      it('should return the report rows when the TOTALS_MODE script property is off', async () => {
        await Clasp.setScriptProperties({ TOTALS_MODE: 'off' }, true);

        const result = await getEventsData([{ name: 'nb_events' }]);

        await Clasp.setScriptProperties({}, true);
        expect(result.filtersApplied).toBe(false);
        expect(result.rows).toHaveLength(referenceRows.length);
      });
    });

    const methodsTested = {};
    global.ALL_REPORT_METADATA.forEach((r) => {
      if (hasNoMetrics(r)) {
        return;
      }

      const method = `${r.module}.${r.action}`;

      const reportParams = JSON.stringify({ ...r.parameters, apiModule: r.module, apiAction: r.action });
      if (methodsTested[reportParams]) {
        return;
      }

      methodsTested[reportParams] = true;
      if (process.env.ONLY_TEST_METHOD && process.env.ONLY_TEST_METHOD !== method) {
        return;
      }

      const paramsSuffix = r.parameters ? `(${Object.entries(r.parameters).map(([k, v]) => `${k}_${v}`).join('_')})` : '';
      it(`should correctly map the schema & data for ${method}${paramsSuffix}`, async () => {
        let result = await Clasp.run('getData', {
          configParams: {
            idsite: env.APPSCRIPT_TEST_IDSITE,
            report: reportParams,
            filter_limit: 5,
          },
          dateRange: {
            startDate: DATE_TO_TEST,
            endDate: DATE_TO_TEST,
          },
        });
        expect(result).toEqual(getExpectedResponse(result, 'data', `${method}${paramsSuffix}`));
      });
    });
  });
});
