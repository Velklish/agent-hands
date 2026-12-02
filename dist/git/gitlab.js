const API_TIMEOUT_MS = 20_000;
export const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
export function projectNamespace(value) {
    if (!isRecord(value) || typeof value.path_with_namespace !== 'string')
        return null;
    const parts = value.path_with_namespace.split('/');
    return parts.length >= 2 && parts.every((part) => /^[\p{L}\p{N}_.-]+$/u.test(part) && part !== '.' && part !== '..')
        && !/\.git$/i.test(value.path_with_namespace)
        ? value.path_with_namespace : null;
}
export class GitLabError extends Error {
    problem;
    constructor(message, problem) {
        super(message);
        this.problem = problem;
    }
    get status() { return this.problem.code === 'http' ? this.problem.status : undefined; }
}
const networkCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH',
    'ENETUNREACH', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);
export function gitLabClient(host, { token, timeoutMs = API_TIMEOUT_MS, request = fetch } = {}) {
    const origin = URL.parse(`https://${host}`);
    if (!origin || origin.host !== host.toLowerCase().replace(/:443$/, '') || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
        throw new GitLabError('Expected a GitLab host, without a scheme or path', { code: 'host' });
    }
    const base = `${origin.origin}/api/v4/`;
    const diagnosticHost = origin.host;
    async function api(pathname, { soft = false } = {}) {
        const url = URL.parse(pathname, base);
        if (!url?.href.startsWith(base))
            throw new GitLabError('GitLab API path leaves /api/v4/', { code: 'path' });
        const headers = token ? { 'PRIVATE-TOKEN': token } : {};
        const signal = AbortSignal.timeout(timeoutMs);
        const isTimeout = (error) => signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
        const timeoutError = () => new GitLabError(`Could not reach ${host}: timed out after ${timeoutMs / 1000} s`, { code: 'network', timeout: true, detail: 'Request timed out' });
        let response;
        try {
            response = await request(url.href, { headers, redirect: 'error', signal });
        }
        catch (e) {
            if (soft)
                return null;
            if (isTimeout(e))
                throw timeoutError();
            const causeCode = e instanceof Error && isRecord(e.cause) ? e.cause.code : undefined;
            const detail = typeof causeCode === 'string' && networkCodes.has(causeCode) ? causeCode : 'Request failed';
            throw new GitLabError(`Could not reach ${host}: ${detail}`, { code: 'network', timeout: false, detail });
        }
        if (!response.ok) {
            if (soft)
                return null;
            throw new GitLabError(`GitLab API ${response.status} from ${diagnosticHost}`, { code: 'http', status: response.status });
        }
        let body;
        try {
            body = await response.text();
        }
        catch (error) {
            if (soft)
                return null;
            if (isTimeout(error))
                throw timeoutError();
            const detail = 'Response body read failed';
            throw new GitLabError(`Could not reach ${diagnosticHost}: ${detail}`, { code: 'network', timeout: false, detail });
        }
        let json;
        try {
            json = JSON.parse(body);
        }
        catch {
            if (soft)
                return null;
            throw new GitLabError(`Invalid JSON from GitLab at ${diagnosticHost}`, { code: 'json' });
        }
        return { json, headers: response.headers };
    }
    async function apiPaged(pathname, { soft = false } = {}) {
        const all = [];
        let page = 1;
        for (;;) {
            const response = await api(`${pathname}${pathname.includes('?') ? '&' : '?'}per_page=100&page=${page}`, { soft });
            if (!response)
                return null;
            if (!Array.isArray(response.json)) {
                if (soft)
                    return null;
                throw new GitLabError('Expected an array from a paginated GitLab endpoint', { code: 'page-items' });
            }
            for (const item of response.json)
                all.push(item);
            const next = response.headers.get('x-next-page');
            if (!next)
                return all;
            if (!/^\d+$/.test(next) || !Number.isSafeInteger(Number(next)) || Number(next) <= page) {
                if (soft)
                    return null;
                throw new GitLabError(`Invalid next page header from GitLab at ${diagnosticHost} on page ${page}`, { code: 'next-page' });
            }
            page = Number(next);
        }
    }
    return { api, apiPaged };
}
