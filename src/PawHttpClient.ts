import * as fs from 'fs';
import * as path from 'path';
import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { ProxyTlsOptions } from './ProxyHelper';

export interface PawConnectionSecurity {
    pawIgnoreCertificateErrors?: boolean;
    pawCaCertificatePath?: string;
}

const caCache = new Map<string, { modified: number; contents: Buffer }>();

export function getPawTlsOptions(config: PawConnectionSecurity): ProxyTlsOptions {
    const caPath = (config.pawCaCertificatePath || '').trim();
    if (!caPath) {
        return { rejectUnauthorized: config.pawIgnoreCertificateErrors !== true };
    }

    if (!path.isAbsolute(caPath)) {
        throw new Error('PAW CA certificate path must be absolute.');
    }
    const resolved = path.resolve(caPath);
    let stat: fs.Stats;
    try {
        stat = fs.statSync(resolved);
    } catch (error: any) {
        throw new Error(`PAW CA certificate file could not be read: ${error.message}`);
    }
    if (!stat.isFile()) {
        throw new Error(`PAW CA certificate path is not a file: ${resolved}`);
    }

    let cached = caCache.get(resolved);
    if (!cached || cached.modified !== stat.mtimeMs) {
        cached = { modified: stat.mtimeMs, contents: fs.readFileSync(resolved) };
        caCache.set(resolved, cached);
    }
    return {
        rejectUnauthorized: config.pawIgnoreCertificateErrors !== true,
        ca: cached.contents
    };
}

export function pawRequestConfig<T>(
    security: PawConnectionSecurity,
    config: AxiosRequestConfig<T> = {}
): AxiosRequestConfig<T> {
    const result = { ...config };
    (result as any).paCodeTls = getPawTlsOptions(security);
    return result;
}

export async function pawRequest<T = any>(
    security: PawConnectionSecurity,
    config: AxiosRequestConfig
): Promise<AxiosResponse<T>> {
    return axios.request<T>(pawRequestConfig(security, config));
}

export function formatPawRequestError(prefix: string, error: any): Error {
    const status = error.response?.status;
    const requestId = error.response?.headers?.['x-request-id']
        || error.response?.headers?.['x-correlation-id'];
    const serverMessage = error.response?.data?.error?.message
        || error.response?.data?.error_description
        || error.response?.data?.message
        || error.response?.data?.error;
    const detail = typeof serverMessage === 'string'
        ? serverMessage
        : error.code === 'SELF_SIGNED_CERT_IN_CHAIN' || error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
            ? 'The PAW certificate is not trusted. Configure a CA certificate or explicitly allow certificate errors for this PAW connection.'
            : error.message;
    const suffix = [
        status ? `HTTP ${status}` : '',
        requestId ? `request ${requestId}` : ''
    ].filter(Boolean).join(', ');
    return new Error(`${prefix}: ${detail}${suffix ? ` (${suffix})` : ''}`);
}
