import React, { useEffect, useMemo, useState } from 'react';
import { FlowComparison, FlowExtraction, FlowStep, FlowStepResult, RequestConfig } from '@everest/core';
import { extractValue } from '../../../main/runtime/flow-extract';
import { useTranslation } from '../../i18n/useTranslation';
import { SFIcon } from '../common/SFIcon';
import { JsonTreeViewer } from '../response/JsonTreeViewer';
import { ExtractionForm, Picked } from './ExtractionForm';
import { StepChanges } from './StepChanges';
import { formatPath, isSecretExtraction, parseForDisplay } from './flow-utils';

type DetailTab = 'response' | 'changes' | 'request' | 'tests' | 'console';

interface FlowStepDetailProps {
    step: FlowStep;
    title: string;
    result?: FlowStepResult;
    comparison?: FlowComparison;
    requests: RequestConfig[];
    takenNames: Set<string>;
    onExtractionsChange: (extract: FlowExtraction[]) => void;
    onIgnoreChange: (ignore: NonNullable<FlowStep['ignore']>) => void;
}

export function FlowStepDetail({
    step, title, result, comparison, requests, takenNames, onExtractionsChange, onIgnoreChange,
}: FlowStepDetailProps) {
    const { t } = useTranslation();
    const [tab, setTab] = useState<DetailTab>('response');
    const [picked, setPicked] = useState<{ value: Picked; key: number } | null>(null);
    const response = result?.response;

    // Paths of an older response may not exist in the new one
    useEffect(() => setPicked(null), [response]);
    const pick = useMemo(() => (value: Picked) => setPicked(last => ({ value, key: (last?.key ?? 0) + 1 })), []);
    const pickFromBody = useMemo(() => (path: (string | number)[]) => pick({ source: 'body', path }), [pick]);

    const tests = result?.testResults ?? [];
    const consoleOutput = result?.consoleOutput ?? [];
    const changeCount = comparison?.steps.find(s => s.stepId === step.id)?.changes.filter(c => c.level !== 'expected').length ?? 0;

    return (
        <div className="flow-detail">
            <h3 className="flow-detail-title">{title}</h3>
            {result?.error && <div className="runner-result-error flow-detail-error" role="alert">{result.error}</div>}

            <section className="flow-extracted">
                <h4 className="flow-section-title">{t('flows.extracted')}</h4>
                {step.extract.length === 0 && !picked && <div className="flow-hint">{t('flows.pickHint')}</div>}
                {step.extract.map(extraction => (
                    <ExtractedRow key={extraction.id} extraction={extraction} result={result} secret={isSecretExtraction(extraction, requests)}
                        onRemove={() => onExtractionsChange(step.extract.filter(e => e.id !== extraction.id))} />
                ))}
                {picked && (
                    <ExtractionForm key={picked.key} picked={picked.value} requests={requests} takenNames={takenNames}
                        onSave={extraction => { setPicked(null); onExtractionsChange([...step.extract, extraction]); }}
                        onCancel={() => setPicked(null)} />
                )}
            </section>

            <div className="runner-detail-tabs" role="tablist">
                {(['response', 'changes', 'request', 'tests', 'console'] as const).map(name => (
                    <button key={name} role="tab" aria-selected={tab === name} className={`runner-detail-tab ${tab === name ? 'active' : ''}`}
                        onClick={() => setTab(name)}>
                        {t(`flows.tabs.${name}`)}
                        {name === 'changes' && changeCount > 0 && <span className="runner-detail-tab-badge neutral">{changeCount}</span>}
                        {name === 'tests' && tests.length > 0 && (
                            <span className={`runner-detail-tab-badge ${tests.every(a => a.passed) ? 'pass' : 'fail'}`}>
                                {tests.filter(a => a.passed).length}/{tests.length}
                            </span>
                        )}
                        {name === 'console' && consoleOutput.length > 0 && <span className="runner-detail-tab-badge neutral">{consoleOutput.length}</span>}
                    </button>
                ))}
            </div>

            <div className="flow-detail-content" role="tabpanel">
                {tab === 'response' && (response
                    ? <ResponseView response={response} onPickBody={pickFromBody} onPickHeader={name => pick({ source: 'header', path: [name] })} />
                    : <div className="flow-hint">{t('flows.noResponse')}</div>)}
                {tab === 'changes' && <StepChanges step={step} comparison={comparison} onIgnoreChange={onIgnoreChange} />}
                {tab === 'request' && (result?.request
                    ? <RequestView request={result.request} />
                    : <div className="flow-hint">{t('flows.noRequest')}</div>)}
                {tab === 'tests' && (tests.length === 0
                    ? <div className="flow-hint">{t('flows.noAssertions')}</div>
                    : tests.map((assertion, i) => (
                        <div key={i} className={`runner-test-row ${assertion.passed ? 'pass' : 'fail'}`}>
                            <SFIcon name={assertion.passed ? 'checkmark.circle.fill' : 'xmark.circle.fill'} size={11} />
                            <span>{assertion.name}{assertion.error && `: ${assertion.error}`}</span>
                        </div>
                    )))}
                {tab === 'console' && (consoleOutput.length === 0
                    ? <div className="flow-hint">{t('flows.noConsole')}</div>
                    : <pre className="runner-response-pre">{consoleOutput.join('\n')}</pre>)}
            </div>
        </div>
    );
}

interface ExtractedRowProps {
    extraction: FlowExtraction;
    result?: FlowStepResult;
    secret: boolean;
    onRemove: () => void;
}

function ExtractedRow({ extraction, result, secret, onRemove }: ExtractedRowProps) {
    const { t } = useTranslation();
    const [revealed, setRevealed] = useState(false);
    const [copied, setCopied] = useState(false);
    const placeholder = `{{${extraction.variable}}}`;

    // An extraction added after the step ran has no result yet, so read it from the response
    const { value, error } = useMemo((): { value?: string; error?: string } => {
        const applied = result?.extracted.find(e => e.extractionId === extraction.id);
        if (applied) return { value: applied.value };
        if (!result?.response) return {};
        try {
            return { value: extractValue(result.response, extraction) };
        } catch (e: any) {
            return { error: e.message };
        }
    }, [extraction, result]);

    const copy = async () => {
        await navigator.clipboard.writeText(placeholder);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
    };

    return (
        <div className="flow-extracted-row">
            <code className="flow-placeholder">{placeholder}</code>
            <button className="flow-btn small" onClick={copy}>{t(copied ? 'common.copied' : 'common.copy')}</button>
            <span className="flow-extracted-value flow-ellipsis" title={formatPath(extraction)}>
                {error ?? (value === undefined ? formatPath(extraction) : secret && !revealed ? '••••••••' : value)}
            </span>
            {secret && value !== undefined && (
                <button className="flow-btn small" aria-pressed={revealed} onClick={() => setRevealed(r => !r)}>{t(revealed ? 'flows.hide' : 'flows.reveal')}</button>
            )}
            <button className="flow-icon-btn" aria-label={t('flows.removeVariable', { name: extraction.variable })} title={t('common.remove')} onClick={onRemove}>
                <SFIcon name="xmark" size={10} />
            </button>
        </div>
    );
}

interface ResponseViewProps {
    response: NonNullable<FlowStepResult['response']>;
    onPickBody: (path: (string | number)[]) => void;
    onPickHeader: (name: string) => void;
}

function ResponseView({ response, onPickBody, onPickHeader }: ResponseViewProps) {
    const { t } = useTranslation();
    const body = useMemo(() => parseForDisplay(response.body), [response.body]);
    return (
        <>
            <div className="flow-response-meta">
                <span className={`runner-detail-value status-${Math.floor(response.status / 100)}xx`}>{response.status} {response.statusText}</span>
                <span>{t('flows.milliseconds', { count: response.time })}</span>
                <span>{t('flows.bytes', { count: response.size })}</span>
            </div>
            {body.isJson
                ? <JsonTreeViewer data={body.value} onPick={onPickBody} />
                : <pre className="runner-response-pre">{response.body || t('flows.emptyBody')}</pre>}
            <details className="flow-headers">
                <summary>{t('flows.responseHeaders', { count: Object.keys(response.headers).length })}</summary>
                {Object.entries(response.headers).map(([name, value]) => (
                    <div key={name} className="flow-header-row">
                        <span>{name}</span>
                        <button className="json-pick" title={t('flows.useValue')} onClick={() => onPickHeader(name)}>{String(value)}</button>
                    </div>
                ))}
            </details>
        </>
    );
}

function RequestView({ request }: { request: RequestConfig }) {
    const { t } = useTranslation();
    const { body, auth } = request;
    const authValue = auth.type === 'api-key' ? auth.apiKey : auth.type === 'none' ? undefined : auth[auth.type];
    const form = body.type === 'form-data' ? body.formData : body.type === 'x-www-form-urlencoded' ? body.urlencoded : undefined;
    const rows = (title: string, list?: { id: string; key: string; value: string; enabled: boolean }[]) => {
        const sent = list?.filter(r => r.enabled && r.key) ?? [];
        return sent.length > 0 && (
            <section>
                <h4 className="flow-section-title">{title}</h4>
                {sent.map((r, i) => <div key={i} className="flow-header-row"><span>{r.key}</span><span>{r.value}</span></div>)}
            </section>
        );
    };
    return (
        <>
            <div className="flow-request-line">{request.method} {request.url}</div>
            {rows(t('flows.params'), request.params)}
            {rows(t('flows.headers'), request.headers)}
            {authValue && (
                <section>
                    <h4 className="flow-section-title">{t('flows.auth')}</h4>
                    {Object.entries(authValue).filter(([, value]) => value).map(([key, value]) => (
                        <div key={key} className="flow-header-row"><span>{key}</span><span>{String(value)}</span></div>
                    ))}
                </section>
            )}
            {form ? rows(t('flows.body'), form) : body.type !== 'none' && body.raw && (
                <section>
                    <h4 className="flow-section-title">{t('flows.body')}</h4>
                    <pre className="runner-response-pre">{body.raw}</pre>
                </section>
            )}
        </>
    );
}
