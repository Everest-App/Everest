import axios from 'axios';

/**
 * Shared axios instance for every outgoing HTTP call.
 *
 * axios identifies itself as `axios/<version>` by default, and some API
 * gateways (e.g. Kong bot detection) answer that with 403 Forbidden.
 * A User-Agent header set on the request, in any letter case, still wins.
 */
export const httpClient = axios.create({ headers: { 'User-Agent': 'Everest' } });
