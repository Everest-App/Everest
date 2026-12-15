import type { AxiosRequestConfig } from 'axios';
import { RequestConfig, ResponseData, CookieJar } from '@everest/core';
import { buildFinalUrl } from '../utils/url-builder';
import { applyAuth } from '../services/auth-service';
import { httpClient } from '../utils/http-client';
import * as http from 'http';
import * as https from 'https';

export interface ExecutorOptions {
    cookieJar?: CookieJar;
    timeoutMs?: number;
    followRedirects?: boolean;
    signal?: AbortSignal;
}

const CERTIFICATE_ERROR_CODES = new Set([
    'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'CERT_UNTRUSTED', 'CERT_REJECTED', 'CERT_SIGNATURE_FAILURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'INVALID_CA', 'HOSTNAME_MISMATCH',
    'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const isCertificateError = (code: unknown) => CERTIFICATE_ERROR_CODES.has(String(code));

export class RequestExecutor {
    // Shared agents to avoid creating new ones per request (prevents socket leaks)
    private static httpAgent = new http.Agent({ keepAlive: true, maxSockets: 10, maxFreeSockets: 5 });
    private static httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 10, maxFreeSockets: 5 });
    // Separate pool, so a verified request never reuses an unverified connection
    private static insecureHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 10, maxFreeSockets: 5, rejectUnauthorized: false });

    // Active abort controller for the current request (single-request mode)
    private currentAbortController: AbortController | null = null;

    /**
     * Abort the currently running request (if any).
     */
    public abort(): void {
        if (this.currentAbortController) {
            this.currentAbortController.abort();
            this.currentAbortController = null;
        }
    }

    /**
     * Destroy shared agents to release all open sockets.
     * Call this on app quit.
     */
    public static destroyAgents(): void {
        RequestExecutor.httpAgent.destroy();
        RequestExecutor.httpsAgent.destroy();
        RequestExecutor.insecureHttpsAgent.destroy();
    }

    public async execute(config: RequestConfig, options: ExecutorOptions = {}): Promise<ResponseData> {
        let url = buildFinalUrl(config);
        const method = config.method;

        // Build headers
        const headers: Record<string, string> = {};
        for (const h of config.headers) {
            if (h.enabled && h.key) {
                headers[h.key] = h.value;
            }
        }

        // Apply Auth
        url = applyAuth(config.auth, headers, url);

        // Append cookies from Jar
        if (options.cookieJar) {
            const cookies = options.cookieJar.getAll(url);
            if (cookies.length > 0) {
                const cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ');
                if (headers['Cookie']) {
                    headers['Cookie'] += `; ${cookieStr}`;
                } else {
                    headers['Cookie'] = cookieStr;
                }
            }
        }

        // Build Data
        let data: any = undefined;
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
            if (config.body.type === 'json' && config.body.raw) {
                headers['Content-Type'] = headers['Content-Type'] || 'application/json';
                data = config.body.raw;
            } else if (config.body.type === 'xml' && config.body.raw) {
                headers['Content-Type'] = headers['Content-Type'] || 'application/xml';
                data = config.body.raw;
            } else if (config.body.type === 'raw' && config.body.raw) {
                data = config.body.raw;
            } else if (config.body.type === 'form-data' && config.body.formData) {
                // Text fields only; file fields are not supported yet.
                const form = new FormData();
                for (const f of config.body.formData.filter(f => f.enabled && f.key)) {
                    form.append(f.key, f.value);
                }
                data = form;
                // The boundary is generated with the body, so a user-supplied
                // multipart Content-Type would describe a body that does not exist.
                for (const name of Object.keys(headers)) {
                    if (name.toLowerCase() === 'content-type') delete headers[name];
                }
            } else if (config.body.type === 'x-www-form-urlencoded' && config.body.urlencoded) {
                headers['Content-Type'] = headers['Content-Type'] || 'application/x-www-form-urlencoded';
                const params = new URLSearchParams();
                for (const f of config.body.urlencoded.filter(f => f.enabled && f.key)) {
                    params.append(f.key, f.value);
                }
                data = params;
            }
        }

        const startTime = performance.now();
        let endTime = 0;
        let responseSize = 0;

        // Create a new AbortController for this request.
        // If an external signal is provided, we tie them together.
        const localController = new AbortController();
        this.currentAbortController = localController;

        // If caller passed an external signal (e.g. from CollectionRunner), forward it
        if (options.signal?.aborted) {
            localController.abort();
        } else if (options.signal) {
            options.signal.addEventListener('abort', () => localController.abort(), { once: true });
        }

        const axiosConfig: AxiosRequestConfig = {
            url,
            method,
            headers,
            data,
            timeout: options.timeoutMs || 0, // 0 = no timeout
            maxRedirects: options.followRedirects === false ? 0 : 5,
            validateStatus: () => true, // Don't throw on 4xx/5xx
            signal: localController.signal,
            transformResponse: [
                (data, headers) => {
                    // Measure size before parsing
                    responseSize = data ? Buffer.byteLength(data, 'utf8') : 0;
                    return data;
                }
            ],
            // Reuse shared agents (prevents socket leaks from per-request Agent creation)
            httpAgent: RequestExecutor.httpAgent,
            httpsAgent: config.verifyTls === false ? RequestExecutor.insecureHttpsAgent : RequestExecutor.httpsAgent,
        };

        try {
            const axiosResponse = await httpClient.request(axiosConfig);
            endTime = performance.now();
            this.currentAbortController = null;

            // Extract set-cookies into Jar
            if (options.cookieJar && axiosResponse.headers['set-cookie']) {
                const setCookies = axiosResponse.headers['set-cookie'];
                for (const cookieStr of setCookies) {
                    this.parseAndSetCookie(url, cookieStr, options.cookieJar);
                }
            }

            return {
                status: axiosResponse.status,
                statusText: axiosResponse.statusText,
                headers: axiosResponse.headers as Record<string, string>,
                body: typeof axiosResponse.data === 'string' ? axiosResponse.data : JSON.stringify(axiosResponse.data),
                contentType: (axiosResponse.headers['content-type'] as string) || '',
                time: Math.round(endTime - startTime),
                size: responseSize,
            };

        } catch (error: any) {
            endTime = performance.now();
            this.currentAbortController = null;

            // Treat abort/cancel as a user-initiated cancellation, not a hard error
            if (
                error.code === 'ERR_CANCELED' ||
                error.name === 'CanceledError' ||
                error.name === 'AbortError'
            ) {
                throw new Error('Request cancelled');
            }

            let errorMessage = error.message;
            if (error.code === 'ECONNABORTED') {
                errorMessage = `Request timed out after ${options.timeoutMs}ms`;
            } else if (isCertificateError(error.code)) {
                // Node appends advice about its own command line flags after a semicolon
                const reason = error.message.replace(/; if the root CA is installed locally.*$/s, '');
                errorMessage = `The server's TLS certificate is not trusted: ${reason} (${error.code}). `
                    + 'If you trust this server, turn off certificate verification in the request Settings tab.';
            } else if (error.response) {
                 // It returned a response but our validateStatus rejected it (if we changed it)
            } else if (error.request) {
                errorMessage = `No response received: ${error.message}`;
            }

            throw new Error(`Request execution failed: ${errorMessage}`);
        }
    }

    private parseAndSetCookie(url: string, cookieStr: string, jar: CookieJar) {
        // Very basic Set-Cookie parsing
        const parts = cookieStr.split(';').map(p => p.trim());
        const [nameValue, ...attributes] = parts;
        const [name, ...valueParts] = nameValue.split('=');
        const value = valueParts.join('=');

        const cookie: any = { name, value };

        for (const attr of attributes) {
            const lower = attr.toLowerCase();
            if (lower.startsWith('domain=')) cookie.domain = attr.substring(7);
            else if (lower.startsWith('path=')) cookie.path = attr.substring(5);
            else if (lower.startsWith('expires=')) cookie.expires = new Date(attr.substring(8)).getTime();
            else if (lower === 'httponly') cookie.httpOnly = true;
            else if (lower === 'secure') cookie.secure = true;
        }

        jar.set(url, cookie);
    }
}
