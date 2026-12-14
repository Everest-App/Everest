import { AuthConfig } from '@everest/core';

/** Read auth parameters: a key/value list in Postman v2.1, a plain object in v2.0. */
function readParams(raw: any): Record<string, string> {
    const entries: Array<[string, any]> = Array.isArray(raw)
        ? raw.map((p: any) => [p?.key, p?.value])
        : Object.entries(raw ?? {});
    return Object.fromEntries(entries
        .filter(([key, value]) => key && value !== undefined && value !== null)
        .map(([key, value]) => [key, String(value)]));
}

/** Convert a Postman auth object. `warn` receives everything that cannot be kept. */
export function fromPostmanAuth(auth: any, warn: (message: string) => void): AuthConfig {
    const params = readParams(auth[auth.type]);
    switch (auth.type) {
        case 'noauth':
            return { type: 'none' };
        case 'bearer':
            return { type: 'bearer', bearer: { token: params.token ?? '' } };
        case 'basic':
            return { type: 'basic', basic: { username: params.username ?? '', password: params.password ?? '' } };
        case 'apikey':
            return {
                type: 'api-key',
                apiKey: { key: params.key ?? '', value: params.value ?? '', addTo: params.in === 'query' ? 'query' : 'header' },
            };
        case 'oauth2': {
            const grantType = params.grant_type ?? 'client_credentials';
            if (grantType !== 'client_credentials' && grantType !== 'authorization_code') {
                warn(`OAuth 2.0 grant type "${grantType}" is not supported`);
            }
            if (params.addTokenTo === 'queryParams') {
                warn('the OAuth 2.0 token will be sent in the Authorization header, not in the query');
            }
            return {
                type: 'oauth2',
                oauth2: {
                    grantType: grantType.startsWith('authorization_code') ? 'authorization_code' : 'client_credentials',
                    accessTokenUrl: params.accessTokenUrl ?? '',
                    clientId: params.clientId ?? '',
                    clientSecret: params.clientSecret ?? '',
                    scope: params.scope,
                    authUrl: params.authUrl,
                    callbackUrl: params.redirect_uri,
                    token: params.accessToken,
                },
            };
        }
        default:
            warn(`auth type "${auth.type}" is not supported`);
            return { type: 'none' };
    }
}

export function toPostmanAuth(auth: AuthConfig): any {
    const build = (type: string, params: Record<string, string | undefined>) => ({
        type,
        [type]: Object.entries(params)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => ({ key, value, type: 'string' })),
    });
    switch (auth?.type) {
        case 'bearer':
            return build('bearer', { token: auth.bearer?.token });
        case 'basic':
            return build('basic', { username: auth.basic?.username, password: auth.basic?.password });
        case 'api-key':
            return build('apikey', { key: auth.apiKey?.key, value: auth.apiKey?.value, in: auth.apiKey?.addTo });
        case 'oauth2':
            return build('oauth2', {
                grant_type: auth.oauth2?.grantType,
                accessTokenUrl: auth.oauth2?.accessTokenUrl,
                clientId: auth.oauth2?.clientId,
                clientSecret: auth.oauth2?.clientSecret,
                scope: auth.oauth2?.scope,
                authUrl: auth.oauth2?.authUrl,
                redirect_uri: auth.oauth2?.callbackUrl,
                accessToken: auth.oauth2?.token,
            });
        default:
            return { type: 'noauth' };
    }
}
