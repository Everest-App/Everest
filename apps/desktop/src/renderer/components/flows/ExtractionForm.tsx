import React, { useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { FlowExtraction, RequestConfig } from '@everest/core';
import { useTranslation } from '../../i18n/useTranslation';
import { formatPath, isSecretExtraction, suggestVariableName, VARIABLE_NAME } from './flow-utils';

export type Picked = Pick<FlowExtraction, 'source' | 'path'>;

interface ExtractionFormProps {
    picked: Picked;
    /** Requests of the whole flow */
    requests: RequestConfig[];
    /** Names already defined by the environment, globals, a collection or another extraction */
    takenNames: Set<string>;
    onSave: (extraction: FlowExtraction) => void;
    onCancel: () => void;
}

/** Name a picked value. The parent gives each pick a new key, so the state starts fresh. */
export function ExtractionForm({ picked, requests, takenNames, onSave, onCancel }: ExtractionFormProps) {
    const { t } = useTranslation();
    const [variable, setVariable] = useState(() => suggestVariableName(picked.path));
    // Follows the name until the user decides
    const [chosenSecret, setChosenSecret] = useState<boolean | null>(null);
    const secret = chosenSecret ?? isSecretExtraction({ ...picked, variable }, requests);
    const valid = VARIABLE_NAME.test(variable);

    const submit = (e: React.FormEvent) => {
        e.preventDefault();
        if (valid) onSave({ id: uuidv4(), variable, ...picked, ...(secret && { secret }) });
    };

    return (
        <form className="flow-extract-form" onSubmit={submit} onKeyDown={e => { if (e.key === 'Escape') onCancel(); }}>
            <div className="flow-extract-source">
                {t('flows.extractFrom')} <code>{formatPath(picked)}</code>
            </div>
            <div className="flow-extract-fields">
                <label className="flow-extract-name">
                    {t('flows.variableName')}
                    <input className="flow-input" autoFocus spellCheck={false} value={variable} aria-invalid={!valid}
                        onFocus={e => e.target.select()} onChange={e => setVariable(e.target.value)} />
                </label>
                <label className="flow-extract-secret" title={t('flows.secretHint')}>
                    <input type="checkbox" checked={secret} onChange={e => setChosenSecret(e.target.checked)} /> {t('flows.secret')}
                </label>
                <button type="submit" className="flow-btn primary" disabled={!valid}>{t('common.save')}</button>
                <button type="button" className="flow-btn" onClick={onCancel}>{t('common.cancel')}</button>
            </div>
            {!valid && <div className="flow-warning error">{t('flows.invalidName')}</div>}
            {valid && takenNames.has(variable) && <div className="flow-warning">{t('flows.nameTaken', { name: variable })}</div>}
        </form>
    );
}
