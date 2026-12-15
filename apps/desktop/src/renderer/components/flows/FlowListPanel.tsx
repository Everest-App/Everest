import React, { useEffect, useState } from 'react';
import { Flow } from '@everest/core';
import { useTranslation } from '../../i18n/useTranslation';
import { isActive, useFlowStore } from '../../store/flow-store';
import { SFIcon } from '../common/SFIcon';

/** Sidebar list of flows. */
export function FlowListPanel() {
    const { t } = useTranslation();
    const { flows, loaded, openFlowId, runs, fetchFlows, createFlow, renameFlow, deleteFlow, openFlow } = useFlowStore();
    const [creating, setCreating] = useState(false);
    const [renamingId, setRenamingId] = useState<string | null>(null);
    const [deleting, setDeleting] = useState<Flow | null>(null);

    useEffect(() => { fetchFlows(); }, [fetchFlows]);

    return (
        <div className="flow-list">
            <button className="kv-add-btn flow-new-btn" onClick={() => setCreating(true)}>
                <SFIcon name="plus" size={11} /> {t('flows.new')}
            </button>
            {creating && (
                <NameInput
                    label={t('flows.name')}
                    onSubmit={name => { setCreating(false); createFlow(name); }}
                    onCancel={() => setCreating(false)}
                />
            )}

            {flows.map(flow => (renamingId === flow.id ? (
                <NameInput
                    key={flow.id}
                    label={t('flows.name')}
                    initial={flow.name}
                    onSubmit={name => { setRenamingId(null); renameFlow(flow.id, name); }}
                    onCancel={() => setRenamingId(null)}
                />
            ) : (
                <div key={flow.id} className={`flow-list-item ${openFlowId === flow.id ? 'active' : ''}`}>
                    <button className="flow-list-open" onClick={() => openFlow(flow.id)}>
                        <span className="flow-list-name">{flow.name}</span>
                        <span className="flow-list-meta">
                            {isActive(runs[flow.id]) ? t(`flows.runState.${runs[flow.id].state}`) : t('flows.stepCount', { count: flow.definition.steps.length })}
                        </span>
                    </button>
                    <button className="flow-icon-btn" aria-label={t('flows.rename', { name: flow.name })} title={t('flows.renameTitle')}
                        onClick={() => setRenamingId(flow.id)}><SFIcon name="pencil" size={11} /></button>
                    <button className="flow-icon-btn" aria-label={t('flows.delete', { name: flow.name })} title={t('common.delete')}
                        onClick={() => setDeleting(flow)}><SFIcon name="trash" size={11} /></button>
                </div>
            )))}

            {loaded && flows.length === 0 && !creating && (
                <div className="empty-state" style={{ height: 120 }}>
                    <div className="empty-state-text">{t('flows.empty')}</div>
                    <div className="empty-state-sub">{t('flows.emptyHint')}</div>
                </div>
            )}

            {deleting && (
                <DeleteFlowModal
                    name={deleting.name}
                    onConfirm={() => { deleteFlow(deleting.id); setDeleting(null); }}
                    onCancel={() => setDeleting(null)}
                />
            )}
        </div>
    );
}

interface NameInputProps {
    label: string;
    initial?: string;
    onSubmit: (name: string) => void;
    onCancel: () => void;
}

function NameInput({ label, initial = '', onSubmit, onCancel }: NameInputProps) {
    const { t } = useTranslation();
    const [name, setName] = useState(initial);
    return (
        <form className="flow-name-form" onSubmit={e => { e.preventDefault(); if (name.trim()) onSubmit(name.trim()); }}>
            <input className="flow-input" autoFocus aria-label={label} placeholder={label} value={name}
                onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') onCancel(); }} />
            <button type="submit" className="flow-btn primary" disabled={!name.trim()}>{t(initial ? 'common.save' : 'common.create')}</button>
            <button type="button" className="flow-icon-btn" aria-label={t('common.cancel')} onClick={onCancel}><SFIcon name="xmark" size={10} /></button>
        </form>
    );
}

function DeleteFlowModal({ name, onConfirm, onCancel }: { name: string; onConfirm: () => void; onCancel: () => void }) {
    const { t } = useTranslation();
    return (
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) onCancel(); }}
            onKeyDown={e => { if (e.key === 'Escape') onCancel(); }}>
            <div className="modal flow-modal" role="alertdialog" aria-modal="true" aria-labelledby="flow-delete-title" aria-describedby="flow-delete-text">
                <div className="modal-header"><span className="modal-title" id="flow-delete-title">{t('flows.deleteTitle', { name })}</span></div>
                <div className="modal-body" id="flow-delete-text">{t('flows.deleteText')}</div>
                <div className="modal-footer">
                    <button className="flow-btn" autoFocus onClick={onCancel}>{t('common.cancel')}</button>
                    <button className="flow-btn danger" onClick={onConfirm}>{t('common.delete')}</button>
                </div>
            </div>
        </div>
    );
}
