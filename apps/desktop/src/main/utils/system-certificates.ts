import * as tls from 'tls';

/**
 * Trust the certificates installed in the operating system as well as the ones
 * bundled with Node, so servers behind a company CA pass verification.
 * Applies to every TLS connection the main process makes.
 */
export function trustSystemCertificates(): void {
    try {
        tls.setDefaultCACertificates([
            ...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]),
        ]);
    } catch (err: any) {
        console.error('[TLS] Could not read the system certificate store:', err.message);
    }
}
