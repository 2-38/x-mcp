/**
 * Map an upstream response to a usable body, an empty page, or a curated ToolError (U1-U17).
 * Pure: the same response always classifies the same way, and messages never include upstream bodies or URLs.
 */
import type { ToolError } from '../contract/errors';
import {
  accountContentRestricted,
  accountNotFound,
  accountSuspended,
  invalidSnowflake,
  parameterRejected,
  postNotFound,
  postRestricted,
  proxyPathRejected,
  queryRejected,
  rateLimited,
  searchUnavailable,
  typeaheadUnavailable,
  unexpectedRedirect,
  unexpectedResponse,
  unexpectedStatus,
  upstreamFailed
} from '../contract/messages';
import type { UpstreamResponse } from '../upstream/client';
import type { RouteKind } from '../upstream/routes';

export type ClassifyContext = { postId?: string; handle?: string; q?: string };

export type Outcome = { kind: 'ok'; body: Record<string, unknown> } | { kind: 'empty' };

const LIST_ROUTES = new Set<RouteKind>(['statuses', 'media', 'articles', 'followers', 'following', 'reposts']);
/** Routes where a 404 means "nothing here" rather than an error. */
const EMPTY_ON_404 = new Set<RouteKind>(['statuses', 'media', 'articles', 'followers', 'following', 'search', 'typeahead', 'trends']);
const POST_ROUTES = new Set<RouteKind>(['status', 'reposts']);
const SEARCH_UNAVAILABLE_RE = /search is unavailable/i;

const rec = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function hasExpectedShape(route: RouteKind, body: Record<string, unknown>): boolean {
  switch (route) {
    case 'status':
      return rec(body.status) !== undefined;
    case 'profile':
      return rec(body.user) !== undefined;
    case 'trends':
      return Array.isArray(body.trends);
    case 'typeahead':
      return Array.isArray(body.users) || Array.isArray(body.topics);
    default:
      return Array.isArray(body.results);
  }
}

export function classify(route: RouteKind, response: UpstreamResponse, context: ClassifyContext): Outcome {
  const body = rec(response.body);
  const code =
    typeof body?.code === 'number' && Number.isInteger(body.code) && body.code >= 400 && body.code <= 599
      ? body.code
      : undefined;
  const status = response.status === 200 && code !== undefined ? code : response.status;
  const message = typeof body?.message === 'string' ? body.message : '';

  if (status === 503 || SEARCH_UNAVAILABLE_RE.test(message)) {
    if (route === 'typeahead') throw typeaheadUnavailable(context.q ?? '');
    if (route === 'search' || SEARCH_UNAVAILABLE_RE.test(message)) throw searchUnavailable(context.q ?? '');
  }
  if (status === 404 && EMPTY_ON_404.has(route)) return { kind: 'empty' };
  if (status >= 300 && status < 400) throw unexpectedRedirect(status);
  if (status >= 200 && status < 300) {
    if (status === 204 && LIST_ROUTES.has(route)) return { kind: 'empty' };
    if (body === undefined || !hasExpectedShape(route, body)) throw unexpectedResponse();
    return { kind: 'ok', body };
  }
  throw failureFor(route, status, body, message, response.headers, context);
}

function failureFor(
  route: RouteKind,
  status: number,
  body: Record<string, unknown> | undefined,
  message: string,
  headers: Headers,
  context: ClassifyContext
): ToolError {
  const postId = context.postId ?? '';
  const handle = context.handle ?? '';
  switch (status) {
    case 400:
      if (body !== undefined && 'allowedPrefix' in body) return proxyPathRejected();
      if (POST_ROUTES.has(route) && message.startsWith('id:')) return invalidSnowflake(postId);
      if (route === 'search' || route === 'typeahead') return queryRejected();
      return parameterRejected();
    case 401:
    case 403:
      return POST_ROUTES.has(route) ? postRestricted(postId, status) : accountContentRestricted(handle, status);
    case 404:
      if (POST_ROUTES.has(route)) return postNotFound(postId, status);
      if (route === 'profile') return body?.reason === 'suspended' ? accountSuspended(handle) : accountNotFound(handle);
      break;
    case 429:
      return rateLimited(parseRetryAfter(headers.get('Retry-After'), Date.now()));
  }
  return status >= 500 ? upstreamFailed(status) : unexpectedStatus(status);
}

const HTTP_DATE_MONTHS: Readonly<Record<string, number>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11
};
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/** Parse an RFC 9110 §5.6.7 HTTP-date strictly in GMT, rejecting non-HTTP date strings and invalid calendar dates. */
function parseHttpDate(value: string, now: number): number | undefined {
  let year: number;
  let monthName: string;
  let day: number;
  let hour: number;
  let minute: number;
  let second: number;
  let isTwoDigitYear = false;

  const imf = IMF_FIXDATE_RE.exec(value);
  if (imf) {
    day = Number(imf[1]);
    monthName = imf[2] ?? '';
    year = Number(imf[3]);
    hour = Number(imf[4]);
    minute = Number(imf[5]);
    second = Number(imf[6]);
  } else {
    const rfc850 = RFC850_DATE_RE.exec(value);
    if (rfc850) {
      day = Number(rfc850[1]);
      monthName = rfc850[2] ?? '';
      year = Number(rfc850[3]);
      isTwoDigitYear = true;
      hour = Number(rfc850[4]);
      minute = Number(rfc850[5]);
      second = Number(rfc850[6]);
    } else {
      const asc = ASCTIME_DATE_RE.exec(value);
      if (!asc) return undefined;
      monthName = asc[1] ?? '';
      day = Number((asc[2] ?? '').trim());
      hour = Number(asc[3]);
      minute = Number(asc[4]);
      second = Number(asc[5]);
      year = Number(asc[6]);
    }
  }

  const month = HTTP_DATE_MONTHS[monthName];
  if (month === undefined || hour > 23 || minute > 59 || second > 60) return undefined;
  const clampedSecond = Math.min(59, second);
  if (isTwoDigitYear) {
    // RFC 9110 §5.6.7: interpret a two-digit year timestamp that appears more than 50 years
    // in the future (by full date/time, not just calendar year) as the most recent past century.
    const nowDate = new Date(now);
    const currentYear = nowDate.getUTCFullYear();
    const cutoff = Date.UTC(
      currentYear + 50,
      nowDate.getUTCMonth(),
      nowDate.getUTCDate(),
      nowDate.getUTCHours(),
      nowDate.getUTCMinutes(),
      nowDate.getUTCSeconds(),
      nowDate.getUTCMilliseconds()
    );
    year = Math.floor(currentYear / 100) * 100 + year;
    if (Date.UTC(year + 100, month, day, hour, minute, clampedSecond) <= cutoff) {
      year += 100;
    } else if (Date.UTC(year, month, day, hour, minute, clampedSecond) > cutoff) {
      year -= 100;
    }
  }
  const ms = Date.UTC(year, month, day, hour, minute, clampedSecond);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month || check.getUTCDate() !== day) {
    return undefined;
  }
  return ms;
}

/** Retry-After as delta-seconds or an RFC 9110 HTTP date, clamped to 1-3600 seconds, defaulting to 60. */
export function parseRetryAfter(value: string | null, now: number): number {
  if (value === null) return 60;
  const trimmed = value.trim();
  let seconds: number;
  if (/^\d+$/.test(trimmed)) seconds = Number(trimmed);
  else {
    const at = parseHttpDate(trimmed, now);
    if (at === undefined) return 60;
    seconds = Math.ceil((at - now) / 1000);
  }
  return Math.min(3600, Math.max(1, seconds));
}
