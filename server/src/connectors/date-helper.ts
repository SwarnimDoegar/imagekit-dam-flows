import { defineConnector, contains } from './kit'

export default defineConnector({
  piece: 'date-helper',
  section: 'Text and data',
  actions: [
    'get_current_date',
    'format_date',
    'extract_date_parts',
    'date_difference',
    'add_subtract_date',
    'next_day_of_week',
    'first_day_of_previous_month',
  ],
  tests: [
    { action: 'get_current_date', input: { timeFormat: 'YYYY-MM-DD', timeZone: 'UTC' }, check: contains('20') },
    { action: 'format_date', input: { inputDate: '2026-10-22', inputFormat: 'YYYY-MM-DD', outputFormat: 'MMMM DD YYYY', inputTimeZone: 'UTC', outputTimeZone: 'UTC' }, check: contains('October 22 2026') },
    { action: 'extract_date_parts', input: { inputDate: '2026-10-22', inputFormat: 'YYYY-MM-DD', unitExtract: ['year', 'month', 'day'] }, check: contains('2026', '22') },
    { action: 'date_difference', input: { startDate: '2026-10-01', startDateFormat: 'YYYY-MM-DD', endDate: '2026-10-22', endDateFormat: 'YYYY-MM-DD', unitDifference: ['day'] }, check: contains('21') },
    { action: 'add_subtract_date', input: { inputDate: '2026-10-22', inputDateFormat: 'YYYY-MM-DD', expression: '+1 day', outputFormat: 'YYYY-MM-DD' }, check: contains('2026-10-23') },
    { action: 'next_day_of_week', input: { weekday: 1, timeFormat: 'YYYY-MM-DD', timeZone: 'UTC', time: '00:00' }, check: contains('20') },
    { action: 'first_day_of_previous_month', input: { timeFormat: 'YYYY-MM-DD', timeZone: 'UTC', time: '00:00' }, check: contains('-01') },
  ],
})
