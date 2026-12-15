import React, { useState } from 'react';
import { FlowComparison } from '@everest/core';
import { useTranslation } from '../../i18n/useTranslation';
import { describeComparison } from './flow-utils';

interface BaselineBarProps {
    comparison: FlowComparison;
    /** Names of the changed steps, such as "2. Get order" */
    changedSteps: string[];
    onAccept: () => void;
}

/** One line that says how the last run differs from its baseline. */
export function BaselineBar({ comparison, changedSteps, onAccept }: BaselineBarProps) {
    const { t } = useTranslation();
    const [confirming, setConfirming] = useState(false);
    const [key, values] = describeComparison(comparison);
    return (
        <div className="flow-baseline">
            <span role="status">{t(key, values)}</span>
            {comparison.canAccept && <button className="flow-btn small" onClick={() => setConfirming(true)}>{t('flows.baseline.accept')}</button>}
            {confirming && (
                <AcceptBaselineModal changedSteps={changedSteps} onCancel={() => setConfirming(false)}
                    onConfirm={() => { setConfirming(false); onAccept(); }} />
            )}
        </div>
    );
}

interface AcceptBaselineModalProps {
    changedSteps: string[];
    onConfirm: () => void;
    onCancel: () => void;
}

function AcceptBaselineModal({ changedSteps, onConfirm, onCancel }: AcceptBaselineModalProps) {
    const { t } = useTranslation();
    return (
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) onCancel(); }}
            onKeyDown={e => { if (e.key === 'Escape') onCancel(); }}>
            <div className="modal flow-modal" role="alertdialog" aria-modal="true" aria-labelledby="flow-accept-title" aria-describedby="flow-accept-text">
                <div className="modal-header"><span className="modal-title" id="flow-accept-title">{t('flows.baseline.acceptTitle')}</span></div>
                <div className="modal-body" id="flow-accept-text">
                    <p>{t('flows.baseline.acceptText')}</p>
                    <p className="flow-section-title">{t(changedSteps.length > 0 ? 'flows.baseline.changedSteps' : 'flows.baseline.noChangedSteps')}</p>
                    <ul className="flow-accept-steps">{changedSteps.map(name => <li key={name}>{name}</li>)}</ul>
                </div>
                <div className="modal-footer">
                    <button className="flow-btn" autoFocus onClick={onCancel}>{t('common.cancel')}</button>
                    <button className="flow-btn primary" onClick={onConfirm}>{t('flows.baseline.accept')}</button>
                </div>
            </div>
        </div>
    );
}
