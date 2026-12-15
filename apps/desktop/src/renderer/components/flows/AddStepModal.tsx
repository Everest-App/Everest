import React, { useMemo, useState } from 'react';
import { useTranslation } from '../../i18n/useTranslation';
import { RequestEntry } from './flow-utils';
import { MethodLabel } from './MethodLabel';

interface AddStepModalProps {
    requests: RequestEntry[];
    onAdd: (itemId: string) => void;
    onClose: () => void;
}

/** Searchable request list, grouped by collection. Stays open so that several steps can be added. */
export function AddStepModal({ requests, onAdd, onClose }: AddStepModalProps) {
    const { t } = useTranslation();
    const [query, setQuery] = useState('');
    const [added, setAdded] = useState<string[]>([]);

    const groups = useMemo(() => {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        const byCollection = new Map<string, { name: string; entries: RequestEntry[] }>();
        for (const entry of requests) {
            const { item, collection } = entry;
            const text = `${item.request.method} ${item.name} ${item.request.url} ${collection.name}`.toLowerCase();
            if (!words.every(word => text.includes(word))) continue;
            const group = byCollection.get(collection.id) ?? { name: collection.name, entries: [] };
            group.entries.push(entry);
            byCollection.set(collection.id, group);
        }
        return [...byCollection.entries()];
    }, [requests, query]);

    return (
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}
            onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
            <div className="modal flow-modal" role="dialog" aria-modal="true" aria-label={t('flows.addStep')}>
                <div className="modal-header">
                    <span className="modal-title">{t('flows.addStep')}</span>
                    <button className="modal-close" aria-label={t('common.close')} onClick={onClose}>×</button>
                </div>
                <div className="flow-picker-search">
                    <input className="flow-input" autoFocus aria-label={t('flows.searchRequests')} placeholder={t('flows.searchRequests')}
                        value={query} onChange={e => setQuery(e.target.value)} />
                </div>
                <div className="modal-body flow-picker">
                    {groups.map(([id, group]) => (
                        <section key={id}>
                            <h3 className="flow-section-title">{group.name}</h3>
                            {group.entries.map(({ item }) => (
                                <button key={item.id} className="flow-picker-item" title={item.request.url}
                                    onClick={() => { onAdd(item.id); setAdded(names => [...names, item.name]); }}>
                                    <MethodLabel method={item.request.method} />
                                    <span className="flow-ellipsis">{item.name}</span>
                                </button>
                            ))}
                        </section>
                    ))}
                    {groups.length === 0 && <div className="empty-state-sub">{t(requests.length ? 'common.noResults' : 'flows.noRequests')}</div>}
                </div>
                <div className="modal-footer">
                    <span className="flow-picker-status" role="status">
                        {added.length > 0 && t('flows.added', { count: added.length, name: added.at(-1) })}
                    </span>
                    <button className="flow-btn primary" onClick={onClose}>{t('flows.done')}</button>
                </div>
            </div>
        </div>
    );
}
