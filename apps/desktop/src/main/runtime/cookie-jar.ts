import { Cookie, CookieJar } from '@everest/core';

export function createCookieJar(): CookieJar {
    const store: Record<string, Cookie[]> = {};

    return {
        get: (url: string, name: string) => {
            const domain = new URL(url).hostname;
            return store[domain]?.find(c => c.name === name);
        },
        getAll: (url: string) => {
            const domain = new URL(url).hostname;
            return store[domain] || [];
        },
        set: (url: string, cookie: Cookie) => {
            const domain = new URL(url).hostname;
            if (!store[domain]) store[domain] = [];
            const idx = store[domain].findIndex(c => c.name === cookie.name);
            if (idx >= 0) store[domain][idx] = cookie;
            else store[domain].push(cookie);
        },
        clear: (url: string, name?: string) => {
            const domain = new URL(url).hostname;
            if (name && store[domain]) {
                store[domain] = store[domain].filter(c => c.name !== name);
            } else {
                delete store[domain];
            }
        }
    };
}
